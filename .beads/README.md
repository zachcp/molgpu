# Beads in molgpu

Use Beads for the project backlog. GitHub hosts the code and pull requests;
there is no GitHub Issues mirror configured.

## Open the local snapshot

Amp installs the Beads CLI at setup and runs a non-destructive bootstrap when
activating or resuming a checkout that has `.beads/issues.jsonl`. For another
workspace with `bd` installed, run this from the repository root:

```sh
export BD_ROUTING_MODE=maintainer
bd --sandbox bootstrap --yes
bd --readonly list --all
bd --readonly show molgpu-sept-6b3
```

Without a shared Dolt remote, a fresh checkout starts from the export in its
checked-out Git revision. The export is partial: it does not contain older
issues such as the `molgpu-sept-634` orientation bead. Missing older IDs are not
a reason to recreate those issues. Bootstrap keeps any existing database as-is;
pulling Git or resuming an existing workspace does not refresh that database.
Treat a database restored from the export as a local reference, not the
project-wide backlog. Avoid force-initializing or replacing a database with this
export.

## Keeping workspaces current

No shared Dolt remote is currently configured in this repository. For a
Git-backed Dolt remote, `bd bootstrap` looks for `refs/dolt/data`. Before
publishing a remote, locate and back up any fuller Beads database, compare it
with the checked-in export by issue ID, and review differences before
reconciling them. Use one approved Dolt remote for the reconciled database, not
a second backlog in GitHub Issues. Once configured and verified, workspaces can
pull at the start of work and push reviewed issue updates to that remote. Until
then, use the checked-in export for the latest published snapshot, not live
status.
