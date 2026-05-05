<!-- Thanks for contributing! A few asks before requesting review: -->

## What does this change?

<!-- One paragraph: what does this PR do, and why? Link to the issue if applicable. -->

## Test coverage

- [ ] `pnpm test` passes locally (you should see 183/183 or higher)
- [ ] `pnpm typecheck` is clean
- [ ] New behavior has a test in `tests/`
- [ ] If touching the pipeline worker, idempotency is preserved (`kp replay <sha>` produces byte-identical output)

## Documentation

- [ ] If adding a CLI subcommand, README's command table is updated
- [ ] If changing config schema, `vault-pipeline.toml.example` is updated and version-bumped
- [ ] If adding a new agent or builder, `CONTRIBUTING.md` reflects the new ownership rules

## Anything reviewers should look at first?

<!-- The hairiest 20 lines of the diff, the design tradeoff you made, the part you're unsure about. -->
