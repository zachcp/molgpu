# Writes site/assets/contact-map/<entry>-esm.json: per-layer, per-head ESM-2
# attention maps for one small structure, as symmetrized + APC residue-pair
# matrices the contact-map page scrubs through (molgpu-sept-a7k).
#
#   .amp/in/orb-backup/esm/venv/bin/python scripts/esm_attention.py 1crn esm2_t12_35M_UR50D
#
# fair-esm gives attention [layers, heads, T, T] with T = L + 2 (BOS, seq,
# EOS). We drop BOS/EOS, symmetrize each head (A + Aᵀ; raw attention is not
# symmetric, but residuePairs requires symmetry), and apply the average product
# correction (APC) used in ESM contact prediction. Each head is stored
# self-normalised to [0, 1] in 1/10000 units; the per-head ranking (and so the
# top-L/5 precision the page reports) is unchanged by that monotonic scaling.
# No model runs in the site. Contacts for the precision check are Cβ–Cβ (Cα for
# glycine) distances < 8 Å from the RCSB PDB, the rule the contact-map page uses.
import json
import sys
import urllib.request

import esm
import numpy as np
import torch

ENTRY, MODEL = sys.argv[1], sys.argv[2] if len(sys.argv) > 2 else "esm2_t12_35M_UR50D"
MIN_SEPARATION = 5
LONG_RANGE = 24
CUTOFF = 8.0
SCALE = 10000

THREE_TO_ONE = {
    "ALA": "A", "CYS": "C", "ASP": "D", "GLU": "E", "PHE": "F", "GLY": "G",
    "HIS": "H", "ILE": "I", "LYS": "K", "LEU": "L", "MET": "M", "ASN": "N",
    "PRO": "P", "GLN": "Q", "ARG": "R", "SER": "S", "THR": "T", "VAL": "V",
    "TRP": "W", "TYR": "Y",
}


def load_chain_a(entry):
    """Chain A sequence (by label_seq order) and Cβ/Cα coordinates from the PDB."""
    text = urllib.request.urlopen(
        f"https://files.rcsb.org/download/{entry.upper()}.pdb", timeout=30
    ).read().decode()
    residues = {}  # seq -> {"comp", "CB", "CA"}
    for line in text.splitlines():
        if not line.startswith("ATOM") or line[21] != "A":
            continue
        if line[16] not in (" ", "A"):  # first altloc only
            continue
        comp = line[17:20].strip()
        if comp not in THREE_TO_ONE:
            continue
        seq = int(line[22:26])
        name = line[12:16].strip()
        if name not in ("CA", "CB"):
            continue
        xyz = (float(line[30:38]), float(line[38:46]), float(line[46:54]))
        residues.setdefault(seq, {"comp": comp}).setdefault(name, xyz)
    order = sorted(residues)
    sequence = "".join(THREE_TO_ONE[residues[s]["comp"]] for s in order)
    contact_atom = []
    for s in order:
        r = residues[s]
        contact_atom.append(r["CB"] if r["comp"] != "GLY" and "CB" in r else r["CA"])
    return sequence, np.array(contact_atom, dtype=np.float64)


def apc(matrix):
    """Average product correction on a symmetric matrix with a zero diagonal."""
    m = matrix.copy()
    np.fill_diagonal(m, 0.0)
    row = m.mean(axis=1, keepdims=True)
    total = m.mean()
    if total == 0:
        return m
    return m - (row @ row.T) / total


def precision(score, contacts, length):
    """Top-⌊L/5⌋ long-range precision of a symmetric score matrix."""
    pairs = [
        (score[i, j], i, j)
        for i in range(length)
        for j in range(i + LONG_RANGE, length)
    ]
    pairs.sort(reverse=True)
    top = pairs[: length // 5]
    hits = sum(1 for _, i, j in top if contacts[i, j])
    return hits, len(top)


def main():
    sequence, coords = load_chain_a(ENTRY)
    length = len(sequence)
    diff = coords[:, None, :] - coords[None, :, :]
    dist = np.sqrt((diff * diff).sum(-1))
    contacts = dist < CUTOFF

    model, alphabet = getattr(esm.pretrained, MODEL)()
    model.eval()
    layers = model.num_layers
    heads = model.attention_heads
    batch = alphabet.get_batch_converter()([(ENTRY, sequence)])[2]
    with torch.no_grad():
        out = model(batch, need_head_weights=True, return_contacts=False)
    # [layers, heads, T, T] -> drop BOS/EOS.
    attn = out["attentions"][0, :, :, 1 : length + 1, 1 : length + 1].numpy()

    maps = []
    best = None
    for layer in range(layers):
        for head in range(heads):
            raw = attn[layer, head]
            scored = apc(raw + raw.T)
            hits, total = precision(scored, contacts, length)
            prec = hits / total if total else 0.0
            if best is None or prec > best["precision"]:
                best = {"layer": layer, "head": head, "precision": prec,
                        "hits": hits, "total": total}
            # Self-normalise to [0, 1] over the scored band (sep >= MIN_SEPARATION).
            band = np.array([
                scored[i, j]
                for i in range(length)
                for j in range(i + MIN_SEPARATION, length)
            ])
            lo, hi = band.min(), band.max()
            span = hi - lo if hi > lo else 1.0
            upper = [
                [round((scored[i, j] - lo) / span * SCALE)
                 for j in range(i + MIN_SEPARATION, length)]
                for i in range(length)
            ]
            maps.append({"layer": layer, "head": head, "upper": upper})

    observed = int(sum(
        contacts[i, j]
        for i in range(length)
        for j in range(i + MIN_SEPARATION, length)
    ))
    print(
        f"{ENTRY} {MODEL}: L={length}, {layers} layers x {heads} heads, "
        f"{observed} observed contacts (sep>={MIN_SEPARATION}); "
        f"best head L{best['layer'] + 1}H{best['head'] + 1} "
        f"top-L/5 long-range precision {best['hits']}/{best['total']} "
        f"({100 * best['precision']:.1f}%)"
    )

    out_path = f"site/assets/contact-map/{ENTRY}-esm.json"
    with open(out_path, "w") as f:
        json.dump({
            "model": MODEL,
            "sequence": sequence,
            "layers": layers,
            "heads": heads,
            "scale": SCALE,
            "minSeparation": MIN_SEPARATION,
            "best": {"layer": best["layer"], "head": best["head"]},
            "maps": maps,
        }, f)
        f.write("\n")
    print(f"wrote {out_path}")


if __name__ == "__main__":
    main()
