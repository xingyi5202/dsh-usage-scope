# Shared governance adoption declaration

The declared v1.5.0 pin becomes effective only after DUS Architecture accepts the exact frozen migration candidate and the accepted commit is integrated into the original main worktree. Until then, the currently effective v1.4.1 pin remains in force. This declaration does not independently accept governance.

## Source and immutable pin

- Logical source: SharedEngineeringGovernance (SEG).
- Durable canonical repository: <https://github.com/xingyi5202/SharedEngineeringGovernance>.
- Declared source version: `v1.5.0`; the tag resolves to commit `5732147802331371bfa221a925aa8783961cc91a` (tree `71baba5107cc4216e6e3cb161d6eb2446a4c0778`).
- Current effective source until acceptance and integration: `v1.4.1` at commit `10739bb3390d252b3fb76bc4d293868bc1fc5ebd` (tree `333f016c3ceb65edde230b9c9eeaaf760c8d2f2a`).
- Canonical shared entry point at the declared commit: [`governance/shared-governance.md`](https://github.com/xingyi5202/SharedEngineeringGovernance/blob/5732147802331371bfa221a925aa8783961cc91a/governance/shared-governance.md).
- Applicable lifecycle contract at the declared commit: [`governance/adoption.md`](https://github.com/xingyi5202/SharedEngineeringGovernance/blob/5732147802331371bfa221a925aa8783961cc91a/governance/adoption.md), entered through [`OPERATIONS.md`](https://github.com/xingyi5202/SharedEngineeringGovernance/blob/5732147802331371bfa221a925aa8783961cc91a/OPERATIONS.md).

## Scope

This existing-project adoption follows the `EXISTING_PROJECT_ADOPTION` operation in `OPERATIONS.md` and the exact lifecycle procedure in `governance/adoption.md`. Within `governance/shared-governance.md`, DUS adopts `Operational entry and admission`; `Authority, execution and failure`, including `Recovery from observed effects`; `Shared applicability and authority admission`; `Delegation, continuation and routing`; `Candidate, review and custody`; `Independent review and integration safeguards`; `Qualification and evidence`; `Consumer admission and contract evidence`; `Evidence retention and destructive disposition`; `Ongoing repository safeguards and publication readiness`; `Logical entries and physical layout` where applicable; `Engineering resource reuse and measurement` where applicable; `Governance evolution and candidate capture`; `Cross-project adoption`; and `Coordinator-to-Architecture handoff`.

Apply the v1.5.0 additions for observed-effect recovery, producer-consumer admission, and resource reuse/measurement where a task's decisions depend on them. They are contextual requirements, not additional blanket Gates or a universal host matrix. The complete shared policy remains at the pinned source. No copied SEG body or moving `main`, `latest`, or tag is authority.

## DUS-local additions and preserved product rules

- Preserve the Safe Public identity `dsh-usage-scope <dsh-usage-scope@example.invalid>`, the tracked fail-closed `.githooks` identity check, mandatory local validation, and the ban on local tags and GitHub Releases.
- Preserve `.work/` as ignored local working space, the tracked LF policy, and the Windows `.bat`/`.cmd` CRLF exceptions. Apply pinned SEG evidence-retention requirements before disposing of evidence; ignore status and age do not authorize disposal.
- Preserve all DSH, package, billing, credential, projection, profile, compatibility, validation, and language contracts in `AGENTS.md`, `DEVELOPMENT.md`, `package.json`, `cordis.patch.yml`, `lib/`, `tests/`, both READMEs, and the localization manifest.
- Keep the English README canonical and `README.zh.md` as its Chinese comprehension snapshot. The earlier 0.9.0 adoption migration synchronized installation and maintenance text without making a package release; the 0.10.0 release synchronized the snapshot under the release-checkpoint rule.
- The project and installed package name is `dsh-usage-scope`; its Host and Loader ID and RPC prefix are `usage-scope`, and its client locale keys use `usageScope`. The 0.10.0 identity migration preserved existing public configuration keys/defaults and the `billingLedger` projection key/state version. Later product changes follow the projection rules in `AGENTS.md` and `DEVELOPMENT.md`; the current state version is recorded in `DEVELOPMENT.md`.

## Exceptions, superseded guidance, and upgrades

- The language delta to SEG release-checkpoint timing is limited to DUS's existing README snapshot rule and the earlier Architecture-authorized 0.9.0 migration synchronization. The English README remains canonical and `README.zh.md` is synchronized at each release. The 0.10.0 release applies that rule; any later non-release synchronization requires Architecture acceptance.
- This Architecture-authorized 2026-12-07 adoption synchronizes the live governance references as non-release documentation maintenance. It does not change the Product version or add a `CHANGELOG.md` entry; `package.json` and both README snapshot versions remain 0.10.3.
- The former v1.4.1 pin and its acceptance remain historical evidence after this declaration takes effect. Only the active declaration and current pointers are superseded, and only after acceptance and integration.
- Installation instructions use the repository's current HTTPS clone URL from GitHub's Code menu, so a repository rename does not leave a stale URL in the README.
- The prior README account alias was verified to resolve to the same repository identity. Its replacement was URL canonicalization, not repair of a broken destination.
- No automatic SEG upgrade is permitted. Each later change of the accepted SEG pin requires a separately authorized DUS Architecture decision and bounded adoption review.
- Publication, remote Git writes, repository visibility changes, and any GitHub rename remain Owner-manual actions.

## DUS-local release replacement

- The one-time 0.10.0 release replaces only local tip `9f033cf0f3f31eafec042156757fd934f00973ee`, retaining published 0.9.0 parent `3179943e077daa3ddcee82b5212b93d7ace5b6e9`. The prior accepted object remains reachable through the local archive ref recorded in the 0.10.0 handoff; its original acceptance and publication history still designate that exact object.
- This disposition changes no shared SEG rule. The replacement requires its own independent Routine review and Architecture acceptance. Remote branch replacement, repository rename, publication, and any GitHub action remain Owner-controlled.
