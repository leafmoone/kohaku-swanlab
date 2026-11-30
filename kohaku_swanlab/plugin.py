from __future__ import annotations

from kohakuterrarium.modules.plugin.base import BasePlugin, PluginContext
from kohakuterrarium.modules.tool.base import BaseTool

from .tools import SwanLabMetrics, SwanLabQuery

_GUIDE = 'Read SwanLab tool usage via info("swanlab:query") or info("swanlab:metrics").'
_DOCS = {
    "query": """# swanlab_query — read experiments and logs

- `projects`: list accessible projects. Use the returned `id` as `project`.
- `runs`: list runs in `project`; `limit` defaults to 15 (1–50).
- `run_detail`: supply `project` and `run_ids: ["id"]`.
- `compare_configs`: supply `project` and `run_ids`; nesting uses dotted keys and missing values are null.
- `tail_logs`: supply `project`, one ID in `run_ids`, optional `level` (`ALL` or `ERROR`) and `limit` (1–250, default 40).

Optional `source` is `local`, `cloud`, or `auto` (the configured default). No action modifies training data.
""",
    "metrics": """# swanlab_metrics — read scalar curves and samples

Supply `source` (`local`, `cloud`, or `auto`), `project`, and a `run_ids` array obtained with `swanlab_query`.
- `series_keys`: one run; returns scalar and sample keys.
- `curves`: one or more runs; optional `keys` selects scalar series. `max_points` caps each curve (2–1000, default 120). Null points are nonfinite gaps, not zeroes.
- `diagnose`: checks crash state, nonfinite data, loss spikes, plateaus and train/validation divergence. Findings are heuristics; cloud curves can be sampled upstream.
- `samples`: one run and one media key in `keys`. Optional `step` selects the exact step; omit it for the newest available step. Returns metadata and URLs, not binary data.
""",
}


class SwanLabPlugin(BasePlugin):
    name = "swanlab"
    description = "SwanLab training experiment monitor, metric curves, and run inspector"
    doc_prefix = "swanlab"

    def on_disable(self) -> None:
        """The read-only tools hold no plugin-owned runtime resources."""

    def contribute_tools(self) -> list[BaseTool]:
        return [SwanLabQuery(), SwanLabMetrics()]

    def get_prompt_content(self, context: PluginContext) -> str:
        return _GUIDE

    def doc_topics(self, context: PluginContext | None) -> list[str]:
        return list(_DOCS)

    def doc_topic(self, topic: str, context: PluginContext | None) -> str | None:
        return _DOCS.get(topic)
