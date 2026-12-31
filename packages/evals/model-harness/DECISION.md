# Evaluation approach

The model harness uses Promptfoo for evaluation alongside repository-owned fixture validation, explicit grading and result checks. Deterministic authorization, effect and durability tests remain separate: a model score cannot establish those properties. Offline replay checks reproducibility without asserting live model quality.

Use reviewed synthetic cases and version the suite, rubric, model configuration and baseline together. Calibrate any model judge against human review before relying on thresholds. A small fixture set cannot establish general model quality, safety or production readiness. See the [harness guide](README.md).
