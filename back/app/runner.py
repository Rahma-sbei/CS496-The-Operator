"""Runs the graph in a background thread so the extension can poll for progress,
and turns graph state into a simple JSON shape for the UI."""
from __future__ import annotations

import threading
import time
import uuid
from dataclasses import dataclass, field
from typing import Optional

from langchain_core.messages import AIMessage, HumanMessage, ToolMessage
from langgraph.types import Command

from .agent import graph_config, initial_state
from .tools import WRITE_TOOLS


def build_trace(messages) -> list[dict]:
    trace: list[dict] = []
    for m in messages:
        if isinstance(m, AIMessage):
            if m.tool_calls:
                for c in m.tool_calls:
                    trace.append({"kind": "call", "tool": c["name"], "args": c["args"],
                                  "write": c["name"] in WRITE_TOOLS})
        elif isinstance(m, ToolMessage):
            text = str(m.content)
            status = "ok"
            if text.startswith("Human denied"):
                status = "denied"
            elif text.startswith("Error"):
                status = "error"
            trace.append({
                "kind": "result", "tool": m.name, "text": text[:1500], "status": status,
                "wrote": m.name in WRITE_TOOLS and status == "ok" and not text.startswith("Already done"),
            })
    return trace


MAX_HISTORY = 20  # messages remembered per chat session (10 exchanges)


@dataclass
class RunRecord:
    id: str
    request: str
    session_id: Optional[str] = None
    status: str = "running"  # running | awaiting_approval | done | error
    trace: list = field(default_factory=list)
    pending: Optional[dict] = None
    final: Optional[str] = None
    stop_reason: Optional[str] = None
    error: Optional[str] = None
    stats: dict = field(default_factory=dict)
    started: float = field(default_factory=time.time)

    def absorb(self, values: dict) -> None:
        self.trace = build_trace(values.get("messages", []))
        self.stats = {k: values.get(k, 0) for k in ("steps", "tokens", "writes")}

    def to_dict(self) -> dict:
        return {
            "run_id": self.id, "status": self.status, "trace": self.trace, "pending": self.pending,
            "final": self.final, "stop_reason": self.stop_reason, "error": self.error,
            "stats": self.stats, "elapsed_s": round(time.time() - self.started, 1),
        }


class RunManager:
    def __init__(self, graph):
        self.graph = graph
        self.runs: dict[str, RunRecord] = {}
        # chat memory: session id -> [Human, AI, Human, AI ...] (requests and final answers only)
        # ponytail: in memory, lost when the server restarts; use a database if it must survive
        self.sessions: dict[str, list] = {}

    def start(self, request: str, session_id: str | None = None, history: list | None = None) -> RunRecord:
        rid = uuid.uuid4().hex[:12]
        rec = RunRecord(id=rid, request=request, session_id=session_id)
        self.runs[rid] = rec
        if session_id and history:
            # the panel keeps the whole chat (also stopped runs, and chats the server forgot after a restart)
            seeded = []
            for ex in history[-(MAX_HISTORY // 2):]:
                if ex.get("final"):
                    seeded += [HumanMessage(content=ex["request"]), AIMessage(content=ex["final"])]
            self.sessions[session_id] = seeded
        history = list(self.sessions.get(session_id, [])) if session_id else []
        threading.Thread(target=self._drive, args=(rid, initial_state(request, history)), daemon=True).start()
        return rec

    def decide(self, rid: str, approved: bool) -> RunRecord:
        rec = self.runs[rid]  # KeyError -> 404 in the API
        if rec.status != "awaiting_approval":
            raise ValueError("This run is not waiting for a decision.")
        rec.status, rec.pending = "running", None
        threading.Thread(
            target=self._drive, args=(rid, Command(resume={"approved": approved})), daemon=True
        ).start()
        return rec

    def stop(self, rid: str) -> RunRecord:
        """The user pressed Stop. A run waiting for approval just stays paused (nothing is written
        without an approval); a running one ends after the step it is in."""
        rec = self.runs[rid]  # KeyError -> 404 in the API
        if rec.status in ("running", "awaiting_approval"):
            rec.status, rec.pending = "stopped", None
        return rec

    def get(self, rid: str) -> RunRecord:
        return self.runs[rid]

    def _drive(self, rid: str, payload) -> None:
        rec = self.runs[rid]
        config = graph_config(rid, tags=["extension"], metadata={"request": rec.request[:200]})
        try:
            for chunk in self.graph.stream(payload, config, stream_mode="values"):
                if rec.status == "stopped":
                    return  # the user pressed Stop: no more steps, nothing is remembered
                if isinstance(chunk, dict) and "messages" in chunk:
                    rec.absorb(chunk)
            if rec.status == "stopped":
                return
            snap = self.graph.get_state(config)
            rec.absorb(snap.values)
            if snap.next:
                pending = [i for t in snap.tasks for i in t.interrupts]
                rec.pending = pending[0].value
                rec.status = "awaiting_approval"
            else:
                last = snap.values["messages"][-1]
                rec.final = str(last.content) or "(no answer)"
                rec.stop_reason = snap.values.get("stop_reason")
                rec.status = "done"
                if rec.session_id:  # remember this exchange for the next prompt of the chat
                    hist = self.sessions.setdefault(rec.session_id, [])
                    hist += [HumanMessage(content=rec.request), AIMessage(content=rec.final)]
                    del hist[:-MAX_HISTORY]
        except Exception as e:  # noqa: BLE001
            if rec.status != "stopped":
                rec.status = "error"
                rec.error = f"{type(e).__name__}: {e}"
