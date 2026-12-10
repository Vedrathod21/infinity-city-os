"""Train + evaluate the baseline classifier on SYNTHETIC data and write weights.

Usage: python -m icos.train_classifier [--out icos/model_weights.json]
Deterministic: fixed seeds, disjoint train / test scene-seed ranges.
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path

import numpy as np
from sklearn.linear_model import LogisticRegression

from . import synth
from .classifier import FEATURE_NAMES, WEIGHTS_PATH, extract_features

TRAIN_SEEDS = range(1_000, 1_000_000)      # scene seeds used for training are drawn from here
TEST_SEEDS = range(5_000_000, 6_000_000)   # disjoint range for held-out evaluation


def make_dataset(n_pos: int, n_neg_each: int, base_seed: int, scene_range):
    rng = np.random.default_rng(base_seed)
    X, y, kinds = [], [], []

    def add(kind, label, count):
        for _ in range(count):
            scene = int(rng.integers(scene_range.start, scene_range.stop))
            shot = int(rng.integers(0, 2**31 - 1))
            params = synth.random_shot_params(rng)
            if kind == "pothole":
                img = synth.render(kind, scene, shot, severity=float(rng.uniform(0.0, 1.0)),
                                   irregular=float(rng.uniform(0.10, 0.35)), **params)
            else:
                img = synth.render(kind, scene, shot, **params)
            vec, _ = extract_features(img)
            X.append(vec)
            y.append(label)
            kinds.append(kind)

    add("pothole", 1, n_pos)
    for k in synth.NEGATIVE_KINDS:
        add(k, 0, n_neg_each)
    return np.array(X, np.float32), np.array(y), np.array(kinds)


def metrics(y_true, y_pred, kinds):
    tp = int(((y_true == 1) & (y_pred == 1)).sum())
    tn = int(((y_true == 0) & (y_pred == 0)).sum())
    fp = int(((y_true == 0) & (y_pred == 1)).sum())
    fn = int(((y_true == 1) & (y_pred == 0)).sum())
    prec = tp / max(tp + fp, 1)
    rec = tp / max(tp + fn, 1)
    f1 = 2 * prec * rec / max(prec + rec, 1e-9)
    per_kind = {}
    for k in sorted(set(kinds)):
        sel = kinds == k
        per_kind[k] = round(float((y_pred[sel] == y_true[sel]).mean()), 4)
    return {"accuracy": round((tp + tn) / len(y_true), 4), "precision": round(prec, 4),
            "recall": round(rec, 4), "f1": round(f1, 4),
            "confusion": {"tp": tp, "fp": fp, "tn": tn, "fn": fn},
            "per_kind_accuracy": per_kind}


def main(out: Path = WEIGHTS_PATH, metrics_out: Path | None = None):
    Xtr, ytr, ktr = make_dataset(400, 80, 11, TRAIN_SEEDS)
    Xte, yte, kte = make_dataset(200, 40, 99, TEST_SEEDS)
    # Rows with an all-zero vector are handled by the rule 'no significant dark region'
    # (predicted no_pothole) and are excluded from model fitting but INCLUDED in metrics.
    nz_tr = Xtr.any(1)
    mean, std = Xtr[nz_tr].mean(0), Xtr[nz_tr].std(0) + 1e-6
    clf = LogisticRegression(C=2.0, max_iter=2000, class_weight="balanced", random_state=0)
    clf.fit((Xtr[nz_tr] - mean) / std, ytr[nz_tr])

    def pipeline_predict(X):
        pred = np.zeros(len(X), dtype=int)
        nz = X.any(1)
        if nz.any():
            pred[nz] = clf.predict((X[nz] - mean) / std)
        return pred

    pred_tr = pipeline_predict(Xtr)
    pred_te = pipeline_predict(Xte)
    result = {
        "data": "SYNTHETIC (procedurally generated, not real photographs)",
        "n_train": int(len(ytr)), "n_test": int(len(yte)),
        "rule_path_fraction_train": round(float((~nz_tr).mean()), 4),
        "train": metrics(ytr, pred_tr, ktr),
        "test_heldout_synthetic": metrics(yte, pred_te, kte),
        "feature_names": FEATURE_NAMES,
        "coef": [round(float(c), 4) for c in clf.coef_[0]],
    }
    weights = {
        "model_version": "icos-cv-logreg-0.1.0-synthetic",
        "feature_names": FEATURE_NAMES,
        "mean": [float(v) for v in mean], "std": [float(v) for v in std],
        "coef": [float(v) for v in clf.coef_[0]], "intercept": float(clf.intercept_[0]),
        "threshold": 0.5,
        "training": {"data": result["data"], "n_train": result["n_train"],
                     "test_accuracy_synthetic": result["test_heldout_synthetic"]["accuracy"]},
    }
    Path(out).write_text(json.dumps(weights, indent=2))
    if metrics_out:
        Path(metrics_out).parent.mkdir(parents=True, exist_ok=True)
        Path(metrics_out).write_text(json.dumps(result, indent=2))
    return result


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--out", default=str(WEIGHTS_PATH))
    ap.add_argument("--metrics", default=str(Path(__file__).parent.parent / "docs" / "eval" / "classifier_metrics.json"))
    a = ap.parse_args()
    print(json.dumps(main(Path(a.out), Path(a.metrics)), indent=2))
