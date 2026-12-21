# Writes site/assets/mpnn/<entry>-esm-dms.json: ESM-2 masked-marginal
# substitution scores for one small structure, as a wild-type-relative
# residueScores matrix the ProteinMPNN explorer colours by a chosen
# substitution (molgpu-sept-4ar).
#
#   .amp/in/orb-backup/esm/venv/bin/python scripts/esm_masked_marginals.py 1crn esm2_t12_35M_UR50D
#
# For each position we mask that residue, run ESM-2, take the full-vocabulary
# log-softmax at the masked position, and report, for each of the 20 standard
# amino acids, delta = log P(substitution) - log P(wild type). This is the
# standard ESM masked-marginal variant-effect score (Meier et al. 2021): 0 at
# the wild-type letter, positive where a substitution is favoured, negative
# where it is depleted. These are log-ratios, not a distribution, so they are
# residueScores (units "delta"), not a residueProfile. No model runs in the
# site. One masked forward pass per residue, batched into a single call.
import json
import sys
import urllib.request

import esm
import numpy as np
import torch

ENTRY = sys.argv[1]
MODEL = sys.argv[2] if len(sys.argv) > 2 else "esm2_t12_35M_UR50D"
ALPHABET = "ACDEFGHIKLMNPQRSTVWY"

THREE_TO_ONE = {
    "ALA": "A", "CYS": "C", "ASP": "D", "GLU": "E", "PHE": "F", "GLY": "G",
    "HIS": "H", "ILE": "I", "LYS": "K", "LEU": "L", "MET": "M", "ASN": "N",
    "PRO": "P", "GLN": "Q", "ARG": "R", "SER": "S", "THR": "T", "VAL": "V",
    "TRP": "W", "TYR": "Y",
}


def chain_a_sequence(entry):
    """Chain A sequence in label_seq order from the RCSB PDB."""
    text = urllib.request.urlopen(
        f"https://files.rcsb.org/download/{entry.upper()}.pdb", timeout=30
    ).read().decode()
    comp = {}
    for line in text.splitlines():
        if not line.startswith("ATOM") or line[21] != "A":
            continue
        if line[16] not in (" ", "A") or line[12:16].strip() != "CA":
            continue
        residue = line[17:20].strip()
        if residue in THREE_TO_ONE:
            comp.setdefault(int(line[22:26]), THREE_TO_ONE[residue])
    return "".join(comp[s] for s in sorted(comp))


def main():
    sequence = chain_a_sequence(ENTRY)
    length = len(sequence)
    model, alphabet = getattr(esm.pretrained, MODEL)()
    model.eval()
    aa_idx = [alphabet.get_idx(a) for a in ALPHABET]

    tokens = alphabet.get_batch_converter()([(ENTRY, sequence)])[2]  # [1, L + 2]
    # One masked sequence per position, batched: row i masks residue i.
    batch = tokens.repeat(length, 1)
    for i in range(length):
        batch[i, i + 1] = alphabet.mask_idx
    with torch.no_grad():
        logits = model(batch)["logits"]  # [L, L + 2, vocab]
    scores = []
    for i in range(length):
        lsm = torch.log_softmax(logits[i, i + 1], dim=-1)[aa_idx].numpy()
        wt = lsm[ALPHABET.index(sequence[i])]
        scores.append([round(float(lsm[j] - wt), 4) for j in range(len(ALPHABET))])

    # The most and least favoured substitutions, as a sanity check.
    best = max(
        ((s, i, j) for i, row in enumerate(scores) for j, s in enumerate(row)),
        key=lambda t: t[0],
    )
    print(
        f"{ENTRY} {MODEL}: L={length}; best substitution "
        f"{sequence[best[1]]}{best[1] + 1}{ALPHABET[best[2]]} delta {best[0]:+.2f}"
    )

    out = f"site/assets/mpnn/{ENTRY}-esm-dms.json"
    with open(out, "w") as f:
        json.dump({
            "model": MODEL,
            "entry": ENTRY,
            "sequence": sequence,
            "alphabet": ALPHABET,
            "scores": scores,
        }, f)
        f.write("\n")
    print(f"wrote {out}")


if __name__ == "__main__":
    main()
