# Changelog

All notable changes to `@molgpu/fields` are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); see
[release procedure](https://github.com/zachcp/molgpu/blob/main/docs/RELEASING.md)
for the procedure.

## [Unreleased]

- Add experimental `byColumn`: colour atoms by any scalar attribute column on a
  sequential ramp over a `domain`, lifting a residue column onto atoms by
  default. The stock path for colouring by a `residueProfileColumns` or
  `residuePairColumns` column, so pages need no hand-built annotation.

- Clarify package examples, generated API documentation and data contracts;
  remove internal work-tracking shorthand from published documentation.

- Scalar constants, linear endpoints and categorical keys reject nonfinite
  parameters. WGSL literal generation now rounds to finite f32, handles exponent
  notation and signed zero, and rejects overflowing or collapsed interpolation
  spans. Volume generators use the same private literal serializer. CPU
  calculations retain JavaScript precision.

- Generated WGSL for `linear(..., { overflow: "wrap" })` preserves both domain
  endpoints like the CPU evaluator, including reversed domains, and wraps only
  outside the closed domain. Curve wrap retains its periodic endpoint behavior.

- `evaluate` and a compiled annotation binding's `fill` reject an annotation
  whose row count differs from the structure's, instead of reading past it.
- Trim internal evaluator constants and identity accessors from the package
  entry; keep constructors, `columnRange` and types needed by public signatures.
- `volumeSample()` without an argument samples the nearest viewer volume
  (`volume:nearest`). `compile` takes its grid as `options.volume`, and
  `evaluate` takes CPU samples as `{ volume }`. Add `readsNearestVolume`.
- Add `byPotential({ range, stops, volume })`, red-white-blue electrostatic
  potential, and `sampleVolumeGradientWgsl`.
- `sampleVolumeWgsl` accepts a samples-free `VolumeGrid`.

- `bySecondaryStructure(fallback)` colours atoms by their residue's `ssCode`
  with Mol*'s secondary-structure theme colours.
- `byCharge(options)` colours by charge on Mol*'s partial-charge scale
  (red-white-blue over `[-1, 1]` e). By default it reads `partialCharge`;
  `column` reads another charge column.
- `attribute(name, { domain: "atom", lift: true })` lifts a custom residue
  column onto atoms through `atoms.residue`, as built-in residue columns already
  lift.
- `attribute` and `columnRange` now use the shared table resolver. Namespaced
  custom columns require a domain; residue columns can be lifted to atoms.

- `volumeSample(volume)`: the scalar value of a `VolumeData` at each atom's
  position. It evaluates on the CPU and compiles to WGSL that agrees within 1e-5
  (relative) at interior, face and outside points. `sampleVolumeWgsl` exposes
  the shared WGSL sampler, and `Binding.volume` names the volume behind a
  `volume:<n>` input.
- Source is TypeScript (`src/*.ts`); the hand-written `index.d.ts` is gone. The
  public API is unchanged, and `Field` stays opaque.

First public release (0.1.0). APIs marked _experimental_ in the README may still
change in 0.x minor releases.

- Typed per-row colour, scalar and label fields over molecular tables, a pure
  CPU evaluator and a renderer-free WGSL code generator.
- Depends on `@molgpu/table`. Align compatible JSR dependency ranges so the
  application resolves one shared copy; structure identity is module-private.
