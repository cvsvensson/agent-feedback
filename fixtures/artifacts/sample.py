"""Sample Python data processing and throughput summary script."""

from dataclasses import dataclass
from typing import Iterable, List, Tuple


@dataclass(frozen=True)
class BenchmarkPoint:
    """Single throughput observation for a given batch size."""

    batch_size: int
    items_per_second: float
    p95_latency_ms: float


def normalize_throughput(points: Iterable[BenchmarkPoint]) -> List[Tuple[int, float]]:
    """Normalize throughput scores relative to the peak batch observation."""
    collected = list(points)
    if not collected:
        return []
    peak = max(point.items_per_second for point in collected)
    if peak <= 0.0:
        return [(point.batch_size, 0.0) for point in collected]
    return [
        (point.batch_size, round(point.items_per_second / peak, 4))
        for point in collected
    ]


def build_default_series() -> List[BenchmarkPoint]:
    """Return deterministic benchmark measurements matching the chart fixtures."""
    return [
        BenchmarkPoint(batch_size=8, items_per_second=120.0, p95_latency_ms=6.4),
        BenchmarkPoint(batch_size=16, items_per_second=210.0, p95_latency_ms=7.8),
        BenchmarkPoint(batch_size=32, items_per_second=340.0, p95_latency_ms=10.2),
        BenchmarkPoint(batch_size=64, items_per_second=420.0, p95_latency_ms=15.1),
    ]


if __name__ == "__main__":
    for batch, ratio in normalize_throughput(build_default_series()):
        print(f"batch={batch:02d} normalized={ratio:.4f}")
