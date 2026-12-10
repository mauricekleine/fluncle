#!/usr/bin/env python3

import json
import os
import sys


def log(message: str) -> None:
    print(f"[cluster] {message}", file=sys.stderr, flush=True)


def fit(k: int, vectors) -> list:
    import numpy as np
    from sklearn.cluster import KMeans

    matrix = np.asarray(vectors, dtype=np.float64)

    if matrix.ndim != 2 or matrix.shape[0] == 0:
        raise ValueError("vectors must be a non-empty 2-D array")

    k = max(1, min(int(k), matrix.shape[0]))

    model = KMeans(n_clusters=k, n_init="auto", random_state=0)
    model.fit(matrix)

    centroids = np.asarray(model.cluster_centers_, dtype=np.float64)

    norms = np.linalg.norm(centroids, axis=1, keepdims=True)
    norms[norms == 0] = 1.0
    normalized = centroids / norms

    return normalized.tolist()


def main() -> int:
    try:
        job = json.load(sys.stdin)
    except json.JSONDecodeError as error:
        print(json.dumps({"error": f"bad job: {error}"}))
        return 1

    if not isinstance(job, dict):
        print(json.dumps({"error": "job must be an object"}))
        return 1

    vectors = job.get("vectors")
    k = job.get("k")

    if not isinstance(vectors, list) or not vectors:
        print(json.dumps({"error": "job.vectors must be a non-empty array"}))
        return 1

    if not isinstance(k, int) or k < 1:
        print(json.dumps({"error": "job.k must be a positive integer"}))
        return 1

    try:
        log(f"fitting k={k} over {len(vectors)} vectors")
        centroids = fit(k, vectors)
    except Exception as error:  # noqa: BLE001 — surface any fit failure as JSON, never a stack trace on stdout
        print(json.dumps({"error": str(error)}))
        log(f"fit failed: {error}")
        return 1

    print(json.dumps({"centroids": centroids}))
    return 0


if __name__ == "__main__":
    sys.exit(main())
