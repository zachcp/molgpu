# molgpu site

The project landing page and maintained WebGPU examples. Application pages are
TSX; `index.html` is only Vite's document shell.

The gallery has five capability examples, each with a few controls:

- Compose: starts with the backbone tube; layer cartoon, sticks, spacefill, a
  glass surface and a sulfur highlight; click to measure; figure mode adds a
  ground plane, SSAO and key-light shadows.
- Select and color: starts with sulfur atoms coloured by element; other queries
  and partial-charge colour; click an atom to fly to its residue.
- Surface and material: a solvent-accessible (default) or solvent-excluded
  surface, opaque, Fresnel glass or bump-mapped pumice, with a two-handle clip
  slab (front and back cuts), roughness, use.gpu environment presets and tone
  mapping.
- Motion: XTC trajectory (with an optional Ramachandran inset), GPU wobble,
  elastic-network dynamics, camera move.
- Volumes: density map, electrostatic potential.

Hashes from the former 16-demo gallery redirect to the matching settings.

Click-to-focus samples a two-frame `CameraCurve` (current pose, then a `focus`
query on the picked residue) through the public `useStructureCameraCurve` on a
local seconds clock, so interactive moves and timeline stories share one easing
path. use.gpu's `EaseToTarget` is not used: its wall-clock exponential ease
depends on history, so it cannot be scrubbed. Only the cartoon casts shadows in
figure mode (see `docs/findings/2026-10-06-shadow-probe.md`).

Each example is one file in `src/demos/examples/`; the page shows that file's
text (Vite `import.meta.glob` with `?raw`) beside the canvas, with a copy
button, so the displayed source is the source that runs. The numbered gallery
navigation switches examples without leaving the page. Scene settings sit next
to the viewer on wider screens, and beneath it on narrow screens; PNG export
lives in the viewer toolbar. The source panel is keyboard-accessible.

`demos/options.ts` owns typed settings and their defaults; `demos/controls.tsx`
renders ordinary React form controls. The page applies legacy presets as one
settings update and derives structure-dependent rendering values separately.
Keep the molecular examples as public-API Live JSX, not form or routing code.

A structure picker switches every example between 1CRN, 1TQN (P450 3A4 with
heme), 1A4Y (inhibitor complex) and 1C3W (bacteriorhodopsin, a membrane protein
with resolved lipids); each has a site selection preset. Partial charges and the
XTC trajectory ship for 1CRN only, so charge colour, the electrostatic potential
and trajectory playback are disabled for the other structures.

`public/data/` holds local example files (see `manifest.json`), served at
`<base>data/<file>` for examples and bundler-free pages. Structure and charge
files are copies of `packages/io/test/fixtures`; the site test checks they
match.

```bash
deno task dev:site
deno task typecheck:site
deno task build:site
deno task test:site
```

## Experiments

`#experiments` lists standalone sketches and is linked from the homepage and
primary navigation. `#experiments/reveal` compares full atoms with an outlined
cartoon under one orbit camera. Drag its vertical divider, or focus it and use
Left/Right and Home/End. Both scenes stay mounted; only the fullscreen shader's
split changes. This deliberately renders two views, not a cheaper single-pass
representation.

The reveal's `assets/6cun.bcif` is from <https://models.rcsb.org/6cun.bcif>
(RCSB PDB, downloaded 2026-11-25). It contains engineered cytochrome c with HEC
heme and the CA1 carbene intermediate, described in
[PDB-101's Artificial Metalloenzymes](https://pdb101.rcsb.org/motm/323). Gold
marks CA1; the experiment compares representations, not a reaction trajectory.

`#experiments/ligand-pose` compares the experimental X4I ligand with its rank-1
DiffDock pose in one view of the 8EYE receptor. Both distance columns use the
same experimental chain A and the minimum heavy-atom separation. At a 4.0 Å
cutoff, a residue can contact both poses, only the experimental pose (lost), or
only the prediction (gained). Selecting a list row or clicking its atoms in the
pocket highlights the same residue. Distances are not bond or affinity scores.

The experiment vendors `assets/ligand-pose/8eye.bcif` from
[RCSB PDB](https://models.rcsb.org/8eye.bcif) (PDB archive data, CC0), and
`assets/ligand-pose/x4i-diffdock.json` from Morehead et al.,
[PoseBench benchmark data](https://doi.org/10.5281/zenodo.19138652)
([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)). The latter is the
X4I fragment extracted with RDKit from
`diffdock_benchmark_method_predictions.tar.gz`, member
`forks/DiffDock/inference/diffdock_posebusters_benchmark_output_2/8EYE_X4I/rank1.sdf`.
Its canonical isomeric SMILES matches
[CCD X4I](https://www.rcsb.org/ligand/X4I). Only the fragment's heavy atoms,
coordinates and bonds are retained. Coordinates are unchanged: the prediction
was made against a holo-aligned predicted receptor and is shown here against the
experimental receptor, not refit to it.

`#experiments/interaction-morph` opens on the whole protein, zooms to the
ligand's pocket (a `ScissorPlane` clips the protein in front of it), isolates
the ligand and its contact residues, then scrubs the same points flat into a
BindView-style 2D interaction diagram (`?pdb=1eve&t=8` picks the complex and the
time). All of it runs in the browser from the loaded structure:

- Bond orders come from the entry's own covalent annotations (`topology.links`);
  no SMILES or external chemistry fetch. [RDKit.js](https://www.rdkit.org/)
  sanitizes the ligand and draws it with CoordGen. It is loaded from its pinned
  jsDelivr build and both files are checked against their SHA-384, so the page
  and its tests need network.
- Contacts adapt the distance rules of
  [BindView](https://github.com/jakob-steuer/bindview)'s `ligand_contacts` (MIT)
  for standard amino-acid partners. Stacking and halogen contacts include angle
  checks; hydrogen bonds use heavy-atom distances and donor/acceptor typing,
  without placing hydrogens. Metal contacts and water bridges are not modeled.
- The view ports BindView's `pose_of`; residues are discs seated by a small
  deterministic placer that favors the side each occupies in 3D.
- Every point's three keyframes are uploaded once per complex. A
  `@molgpu/timeline` curve picks which two to blend, and WGSL positions the
  sticks, bonds and atom dots (workbench `LineLayer`/`PointLayer`), so a frame
  writes only uniforms. `@use-gpu/plot` draws contacts, discs and labels;
  Molgpu's `Cartoon` gives context and fades out. Plot 0.21.0 shapes take CPU
  positions only and do not draw `dash`, so those few marks are computed and
  dashed on the CPU.

1T46 (c-Kit with imatinib) is BindView's reference case; its golden graph and
PLIP table are test-only oracles in `test/fixtures/interaction-morph/` (see the
NOTICE there). 1EVE (acetylcholinesterase with donepezil) is not in BindView's
data, nor are 1M17 (EGFR with erlotinib), 1HSG (HIV-1 protease with MK1, bound
between both chains), 1STP (streptavidin with biotin) and 2RH1 (β2-adrenergic
receptor with carazolol); those have no oracle. All
`assets/interaction-morph/*.bcif` are from <https://models.rcsb.org/> (PDB
archive data, CC0, downloaded 2026-12-03).

1VFB (the D1.3 antibody Fv with hen lysozyme) runs the same story on an
antibody–antigen interface, with no ligand and no RDKit.js. Contacts apply the
same distance rules residue to residue. The view is turned so the antibody sits
above the antigen, and the diagram is DIMPLOT-style: paratope residues on a
strip above, epitope residues below, each in its 3D order across the interface
(two staggered rows when a side has more than six). The antibody chains (L, H)
are named in the complex list, because Molgpu's tables do not carry entity
names. The hydrogen bonds in Amit et al., Science 233:747 (1986), Table 3, are a
test oracle.

2VLL (HLA-A2 with the influenza M1 peptide GILGFVFTL) and 1DLH (HLA-DR1 with the
HA 306–318 peptide) treat the presented peptide as a ligand: its own chain, with
each residue's `chem_comp_bond` rows joined by backbone C–N links between
consecutive positions in the same chain when less than 2 Å apart and not already
declared. RDKit.js draws it, and the groove's residues are seated around it like
any ligand's. Their conserved hydrogen bonds to the peptide (the class I end
pockets; the class II backbone network of Zhou et al., J Immunol 183:4187, 2009)
are test oracles. Around a peptide and on an antibody interface, a residue's
fill is its chemistry and its outline, sticks and cartoon are coloured by the
chain group it comes from, named in a legend. (Canvas labels name chains by id:
Greek letters do not draw with the bundled text renderer.)
`#experiments/contact-map` links an 80 × 80 predicted contact map to the crystal
structure of the biotin carrier domain (1BDO chain A). PDNET scores occupy the
upper triangle; observed contacts (Cβ–Cβ distance <8 Å, Cα for glycine) occupy
the lower triangle. Both halves exclude sequence separations <5. Precision is
the fraction of observed contacts among the top ⌊L/5⌋ predictions at sequence
separation ≥24: 15/16 (93.75%) for 1BDO. Select either half to see the score,
crystal distance and any top-prediction rank, and to highlight both Cα
endpoints. Pick a Cα bead to select its row. Arrow keys move the map selection;
Escape clears it.

`assets/contact-map/1bdo.bcif` is from
[RCSB PDB](https://models.rcsb.org/1bdo.bcif) (PDB archive data, CC0).
`1bdo-pdnet.json` contains the unchanged numeric scores from the
[DISTEVAL PSICOV `1bdoA.rr` example](http://deep.cs.umsl.edu/disteval/static/data/psicov150/contacts/1bdoA.rr)
for [PDNET-Contact](https://doi.org/10.1038/s41598-020-70181-0). It retains the
sequence and the last column of the CASP RR records, in upper-triangular order:
row `i` begins at column `i + 5`. These are model scores for a contact within 8
Å (Cβ, or Cα for glycine), not measured distances. No model runs in the site.

`?data=1crn` shows mean-field DCA couplings for crambin instead, computed by
`scripts/msa-couplings.ts` from the ColabFold UniRef alignment that
`scripts/msa-profiles.ts` reads (365 sequences, Neff 174, APC-corrected). Their
top ⌊L/5⌋ long-range precision is 4/9. Both matrices are `@molgpu/table` residue
pairs: the page ranks top pairs with `topResiduePairs`, colours Cα beads by
their value with the selected row through `residuePairColumns`, and draws the
top long-range pairs as lines from the static crystal coordinates. Fixture
positions join chain A's `labelSeq` values and the page checks each residue's
identity first; this is not a general sequence aligner.

`?data=esm` shows a stack of ESM-2 attention heads for crambin, scrubbed by a
layer and head picker. Each head is one `@molgpu/table` residue-pair matrix, so
the same ranking, bead colouring and pair lines drive it; the page opens on the
head that best recovers crystal contacts (layer 1, head 13: 6/9 top ⌊L/5⌋
long-range, against the couplings' 4/9) and names it. The fixture
`assets/contact-map/1crn-esm.json` holds every head's symmetrised, APC-corrected
map, self-normalised, written by `scripts/esm_attention.py` from ESM-2
(`esm2_t12_35M_UR50D`); that script needs Python with `torch` and `fair-esm`, so
it is the one dev-time generator outside Deno. No model runs in the site.

`#experiments/pluck` treats a protein's Cα trace as an illustrative string. Its
protein picker reuses the gallery's local crambin, P450, inhibitor-complex and
bacteriorhodopsin structures. Switching proteins resets the wave, residue list
and camera; a superseded load cannot replace a newer selection. Each continuous
chain run has its own pinned endpoints. Choose a residue and press Pluck
(keyboard accessible), or right-click the line to pluck the picked residue.
Orbit and zoom remain available. A thin grey trace shows the unmodified
backbone; Reset restores it immediately. On narrow screens the controls sit
above the canvas rather than obscuring the protein.

The CPU prepares atom-row and segment mappings once per protein. A native
use.gpu compute pass samples the nearest molecular coordinate source and caches
the damped fixed-end displacement once per Cα. The line shader evaluates a
Catmull–Rom spline through those GPU positions. Plucking changes uniforms, not
the structure's coordinates or a CPU-generated mesh, and its animation clock
stops after the wave decays. Sequence distance and transverse displacement are
artistic choices: this is not a normal-mode calculation, force field or
molecular dynamics model.

`#experiments/models` draws weight layouts from catalog headers, a runnable toy
MLP, or a local `.safetensors` checkpoint. Files up to 256 MiB decode supported
float weights. Matrices above the GPU storage binding limit use GPU-computed 32
× 32 mean-absolute-weight snapshots: original slab dimensions are preserved, and
hover reports tile row/column ranges rather than individual signed values. Only
the compact grid is read back, for hover and color scaling. Each matrix still
uses one draw call per frame. Smaller matrices bind their real signed weights
directly. Larger files, packed-FP4 headers and matrices exceeding the GPU
allocation limit remain shape-only; no full checkpoint download or FP4
dequantization is implied by a catalog view.

The genomic entries include Evo 1 (8K base) and Nucleotide Transformer v2 (50M,
multi-species). The RNA entry is RNAErnie (the Taykhoom port). Like the protein
language models, these entries show matrix shapes only, not inference or
molecular structures.

Model and ProteinMPNN weight stacks use native use.gpu canvas, orbit controls,
camera, procedural faces and frame scheduling. The stack keeps only the
model-specific layout, focus and matrix/cell picking; rendering borrows the
model's storage buffers without copying or taking ownership. Transitions request
frames only while moving.

ProteinMPNN's 2-D heatmaps likewise use native AutoCanvas and fullscreen shader
drawing over the same borrowed storage buffers. Matrix palettes, transpose and
row picking/highlighting remain local. Sized, positioned parents preserve the
strip and flow layouts; highlights, resize and explicit `draw()` calls request
frames, while idle maps do not continuously render. Destroy unmounts drawing
before the model or flow panel releases its buffers.

On narrow screens, ProteinMPNN controls and probability strips fit the page.
Dense encoder/decoder flows retain their matrix width inside named, focusable
scroll regions; use the horizontal scrollbar or keyboard to reach later columns.

ProteinMPNN's two decodes and a precomputed MSA are `@molgpu/table` residue
profiles. Their entropy and native-letter columns drive the certainty and MSA
colourings, and the MSA strip and purple bars sit beside the model's outputs.
`assets/mpnn/msa-profiles.json` holds amino-acid frequencies per SEQRES position
for 1CRN, 1EMA and both 1A4Y entities, written by `scripts/msa-profiles.ts` from
a ColabFold MMseqs2 UniRef search (`api.colabfold.com`, mode `env`, December
2026). Sequences are weighted by 1/(neighbours at ≥80% identity) with one
uniform pseudo-sequence. The page joins rows through each chain's entity and
`labelSeq`, checks the residue letter, and hides the MSA views when any model
position is missing. No alignment runs in the site.

A sequence logo draws the same MSA profile as stacked letters: each column's
total height is its information content in bits (log₂21 − Shannon entropy) and
each letter's height is its probability times that, tallest first, coloured by
chemistry. It shares the strips' columns, so hovering it selects a residue and a
3D selection highlights its column. The logo is a 2-D-canvas view
(`mpnn/sequence-logo.ts`) with the strips' `rowAt`/`highlight`/`draw` surface.

The "ESM Δ of chosen aa" metric colours the structure by a precomputed ESM-2
masked-marginal scan, a `@molgpu/table` residue scores value (wild-type-relative
log-ratios in `delta` units, not a profile). `assets/mpnn/1crn-esm-dms.json`
holds the 46×20 scan for 1CRN, written by `scripts/esm_masked_marginals.py` from
`esm2_t12_35M_UR50D` (native letters score 0). `mpnn/esm-scores.ts` joins it to
model positions through `labelSeq`, checks the residue letter, and hides the
metric when any position is missing. The amino-acid picker chooses the
substitution; a diverging ramp centred on the wild type shows blue for depleted
and orange for favoured. No model runs in the site.
