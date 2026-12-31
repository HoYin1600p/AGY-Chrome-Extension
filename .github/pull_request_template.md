## Summary
Describe what changed and why.

## Scope & Safety Checklist
- [ ] Changes are focused and documented where behavior/constants changed (`docs/PROTOCOL.md`, `docs/SECURITY.md`, plugin `SKILL.md` if applicable).
- [ ] Preserves security invariants in `docs/SECURITY.md` (zero TCP ports, human-only authority, URL-policy validation, no leaked credentials/session handles).
- [ ] No private local paths, tokens, cookies, or personal information included.

## Verification
List exact commands run and results (or mark `untested` with reason):
- [ ] `cargo fmt --all -- --check`
- [ ] `cargo clippy --workspace --all-targets -- -D warnings`
- [ ] `cargo test --workspace`
- [ ] `npm run codegen:check`
- [ ] `npm run ext:typecheck`
- [ ] `npm run ext:lint`
- [ ] `npm run ext:test`
- [ ] `npm run verify:contracts`
- [ ] `npm run verify:plugin`
