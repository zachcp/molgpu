# Interaction-morph test oracles

Test-only fixtures for `site/test/interaction-morph.test.ts`. The experiment
never loads them; it computes its contacts and layout in the browser.

- `kit_imatinib.detailed.graph.json`: BindView's golden diagram graph of
  imatinib in c-Kit (PDB 1T46), from
  [jakob-steuer/bindview](https://github.com/jakob-steuer/bindview) at
  `9f9b030d877ae386cc47a1572b94bc5d3109e2e1`, `tests/golden/`. MIT licence,
  Copyright (c) 2026 Jakob Steuer.
- `kit_imatinib.interactions.tsv`: BindView's
  `testdata/kit_imatinib/interactions.tsv` from the same commit. BindView's
  NOTICE says these tables "were written by PLIP (Adasme et al., Nucleic Acids
  Res. 2021, 49, W530), which is GPL-2.0 and not part of this repository". It is
  derived contact data used only as a comparison oracle; no PLIP code is used.
