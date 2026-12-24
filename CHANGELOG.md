# Changelog

This file records user-visible changes. For development context and technical decisions, see [DEVELOPMENT.md](DEVELOPMENT.md).

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.12.0] - 2026-12-24

### Added

- Add a price history view to the usage detail popup, opened with **Price history**. For a model and an enabled currency it shows step charts of the cache-hit, cache-miss and output prices in peak and off-peak periods, the values of a selected period, and a table of all periods with links to the official announcements or the price page. Models priced with `overridePricing` show the configured prices without official periods. Restart DSH after updating.

### Fixed

- Keep the detail popup below the title bar of DSH Desktop on Windows. A tall popup could extend into it, where the title bar and the window buttons took the pointer from its controls.

### Changed

- Name the project, `dsh-usage-scope`, in the copyright line of the MIT License. The license terms are unchanged.

## [0.11.1] - 2026-12-23

### Changed

- Require DSH 0.3.0-rc.4 or later for the two experimental Local Today options, instead of exactly 0.3.0-rc.4. Both were validated on 0.3.0-rc.4 and 0.3.0-rc.5; compatibility with later versions has not been verified. The minimum DSH version of the plugin is unchanged. [Compatibility scope](DEVELOPMENT.md#0111-host-compatibility)

## [0.11.0] - 2026-12-23

### Added

- Add an experimental restart cache for Local Today, off by default. With `localCache`, an unchanged Session log does not have to be read through DSH again after a restart. [Setup](README.md#experimental-local-today-options)
- Add experimental parallel reads for a large first Local Today calculation, off by default. `readWorkers` sets the largest number of extra processes, from 2 to 16. The default 1 starts none. Fewer processes start when processors or free memory are short.
- Show in the usage detail popup whether these two options are in effect or why not, with the configured, started and useful number of processes.

### Changed

- Reuse verified Session totals for usage refreshes and small live updates, and share validated reads with subagent discovery, to speed up Subagents and Local Today. Read Session and Subagents logs before Local Today. Large profiles can still take time on first demand.
- Limit the two experimental options to DSH 0.3.0-rc.4, on which they were checked. Other DSH versions read Local Today as usual, and the minimum DSH version is unchanged. [Compatibility scope](DEVELOPMENT.md#0110-host-compatibility)

### Fixed

- Show Session and Subagents usage soon after DSH Desktop restarts with an open Session, instead of “Unavailable” for about a minute.

## [0.10.4] - 2026-12-19

### Fixed

- Recognize the coherent official API-key provider labels used by DSH 0.3.0-rc.4 when querying balance. Mixed or ambiguous declarations still fail closed.
- Report model-version changes separately from numeric price changes in the upstream checker. Refresh the official Flash-1214 documentation baseline without changing token or request rates.

## [0.10.3] - 2026-12-03

### Fixed

- Give the billing dock a definite width bounded by the input card, so a new Session without native statistics does not depend on its contained billing text to establish the parent width. Preserve container breakpoints and restore native dock sizing when the plugin is absent.
- Refresh Session, Subagents and Local Today after usage and Session-removal events, coalesce shared Local Today scans, and reject results from an obsolete date, time zone, or usage generation.
- Derive Subagents status from descendant usage independently of the coordinator; show incomplete membership separately from unknown observed cost so an unpriced partial tree cannot display a zero amount.
- Bound Host usage reads to 55 seconds, release cancelled or superseded flights for retry, and prevent late results from entering caches. Dispose observation leases on early exits, failures, and late completion.
- Recalculate usage completeness, reasoning presence, and price validity when an authoritative sample replaces an earlier sample in the same slot; retain genuinely additive retry contributions.

### Changed

- Publish Session, Subagents and Local Today independently. In two paired runs on 398 fixed Session logs with Local Today running, Session first appeared in 0.74–1.12 s, down from 36.50–37.57 s on the previous implementation. [PERF01 measurements](DEVELOPMENT.md#isolated-performance-measurements)
- Advance `billingLedger` from state version `9` to `10` to refold persisted events with reversible validity metadata. Expose usage completeness and reasoning presence as nonsecret refresh signals; retain the projection key, public configuration, model rates, calendar, and balance routes.
- Document the one-minute displayed-usage fallback and synchronize the Chinese README snapshot.
- Verify early Session publication, switching Sessions during a Tree read, and new-Session footer layout on DSH Desktop `0.2.2-rc.5`. [Validation scope and limits](DEVELOPMENT.md#desktop-validation-scope)

## [0.10.2] - 2026-11-29

### Added

- Bundle China's official 2027 statutory-holiday calendar for all-day off-peak pricing and localized holiday labels; preserve weekend makeup workdays as off-peak and retain the weekday/weekend fallback for unbundled years.

### Changed

- Advance `billingLedger` to state version `9` so persisted events are refolded with the 2027 holiday classification; the projection key, state/wire shapes, model rates, and balance routes remain unchanged.
- Clarify the README's DeepSeek local-estimate scope and synchronize its Chinese release snapshot.

### Fixed

- Distinguish historical projection-version notes from the current contract in development and adoption documentation.
- Extend the existing language-check exception to annual calendar data and restore the dependency-free Host test harness's schema-constructor and real usage-fold bindings; schema validation still requires the declared runtime dependencies.

## [0.10.1] - 2026-11-26

### Changed

- Repair the upstream pricing checker to read current Search/Fetch fees and server-side policy from DeepSeek's bilingual Markdown pricing sources, preserving the November 1 historical start separately from the November 18 end of per-tool charges.
- Refresh the official-source baseline and clarify that direct API requests remain priced per success while server-side tool results are billed as model-token usage.

## [0.10.0] - 2026-11-25

### Changed

- Rename the installable package and project to `dsh-usage-scope`, with matching `usage-scope` Host, Loader, RPC, DOM, and CSS identities and `usageScope` locale keys. Existing public configuration fields/defaults and the `billingLedger` projection key/state version `8` remain unchanged.
- Add upgrade instructions for existing Desktop Git and local-directory installations that preserve the profile's configuration and bundle ordering.
- Keep installation instructions based on the current GitHub Code HTTPS URL so a repository rename does not leave a stale URL in documentation.
- Document the Owner-led maintenance policy, MIT fork rights, and the absence of external change submissions or support commitments.

## [0.9.0] - 2026-11-09

Current maintained usage and documentation target DSH Desktop.

### Added

- Provider-billed Session accounting from own usage events: assistant messages, attempts, stream replacement, retry semantics, and per-request model/provider attribution.
- Authoritative Multi-Agent aggregation through DSH `subagents.listDescendants`, with Coordinator Direct, descendant-only Subagents Aggregate, Tree cumulative/today totals, and truthful partial/unknown/unavailable states.
- A responsive Usage & Billing footer with Session, Subagents, Local Today, and Balance scopes; a centered pricing-period pill; 2×2 desktop layout; and a 1-column narrow fallback.
- A detailed accounting popup with per-scope cache-hit and sequential input/cache-read/cache-write/output/reasoning token rows, grouped integer formatting, accessible open/close behavior, and approximately 600px native-density desktop width.
- An independent Local Today scope with progressive loading, authoritative same-day accounting, `observeSession` fast path with `readSession` fallback, and per-date/time-zone caching.

### Changed

- Await asynchronous DSH Session Projection registration and expose the accepted billingLedger read model without blocking plugin startup.
- Replace the previous Session/Tree overlapping cost display with non-overlapping Session and descendant-only Subagents scopes; Tree total is now explanatory only.
- Keep Balance as an independent scope with truthful loading, available, and unavailable display states.
- Bump the billing projection state version to `8` so existing Sessions are refolded under the accepted accounting and read-model shape.
- Retain `engines.dsh >=0.2.1-rc.1`; 0.9.0 was runtime-qualified on DSH `v0.2.2-rc.1` (Host protocol 4, Node `v24.20.0` in the qualification environment).

### Fixed

- Exclude fork-inherited prefixes from descendant billing by honoring `inheritedEventCount`.
- Preserve attempt and retry usage without double-counting the final message or its stream sample.
- Remove the DSH v0.2.2 per-Session persistence-listing preflight from Local Today while retaining the authoritative fallback.
- Report reasoning as `—` when the provider omits the field, while showing an explicitly reported zero as `0`; reasoning remains informational and part of output, never billed again.
- Prevent Balance from showing Normal while all authoritative amounts are unavailable, and never fabricate zero.
- Keep the compact layout Session-independent with a plugin-owned responsive container: 2×2 on ordinary desktop widths and 1×4 only when genuinely narrow.

Provider reconciliation qualification: **PASS** — exact frozen Provider D was CNY `0.01465588`; the entire local residual (245 uncached-input tokens, 6 output tokens, CNY `0.00026900`) was identified as the auxiliary provider-backed session-title request outside accepted Session usage events.

## [0.8.6] - 2026-10-17

### Changed

- Set the minimum DeepSeek Harness version to `>=0.2.1-rc.1`; `v0.2.1-rc.2` remains the latest observed working runtime.
- Refresh official DeepSeek news and pricing references for the V4.1-Flash-1017 serving update and Search/Fetch request fees.
- Harden the upstream documentation checker against unrecognized request charges, ambiguous or duplicate token-price rows, ambiguous billing-start markers, and invalid dates; add offline parser and CLI exit-status regression tests.
- Clarify that Session cost estimates cover model token usage and do not include Search/Fetch request fees.

## [0.8.5] - 2026-10-17

### Changed

- Declare DeepSeek Harness `v0.2.1-rc.1` as the sole supported prerelease.

### Fixed

- Handle the Session Controller projection response discriminant and reject migration-required cache hints before provider selection or credential access.

## [0.8.4] - 2026-10-17

### Changed

- Include unexpired grants in the displayed balance for both DeepSeek API-key and DSH account-login routes. The official route uses `total_balance`; the account route sums DSH's recharge and bonus wallets.

### Fixed

- Retry transient Session-selection, RPC initialization, and account-service failures twice with short delays, so the first conversation can recover after DSH finishes startup without waiting for the regular five-minute refresh.

## [0.8.3] - 2026-10-11

### Fixed

- Use the client time zone for the open Session's daily cost, matching the all-session daily estimate, while retaining Beijing time for pricing.
- Stop balance polling when disabled without interrupting cost or all-session aggregation.
- Clear balances immediately when the Session, selected provider, verified official route, or credential reference changes; expire successful values after five minutes, reject late results, and settle refreshes into an unavailable state after errors.

### Security Hardening

- Follow the effective provider selected in the current DSH Session. Account balances use only DSH's account service; official balances require the verified canonical route and its configured credential reference. Never select from credential availability or fall back across providers.
- Restrict API-key balance requests to `https://api.deepseek.com/user/balance` over HTTPS with redirects rejected. Keep credentials Host-side and reject custom gateways before resolving them.
- Invalidate in-flight work on credential-reference changes, bound and cancel official balance requests, cap parsed response bodies at 64 KiB, and return sanitized unavailable errors without exposing secrets in client state or Session events.

## [0.8.2] - 2026-10-10

### Changed

- Use the current client IANA time zone for the all-session daily estimate in Web and Desktop while retaining Beijing time for peak/off-peak pricing.
- Keep the daily estimate independent of DeepSeek API-key or account-login authentication; use the active profile's session logs in either mode.

## [0.8.1] - 2026-10-10

### Changed

- Set DeepSeek Harness `v0.2.0-rc.2` as the compatibility target.

### Fixed

- Refresh the all-session daily estimate after the open session's daily cost changes or a session closes, coalescing short event bursts instead of waiting for the five-minute fallback.
- Use one shared client scheduler for balance, all-session daily cost, and period-label checks; check the period label on Beijing hour boundaries instead of every minute.

## [0.8.0] - 2026-10-09

### Added

- Added a second billing line with the current Beijing day's estimated cost across live and persisted sessions in the current DSH profile, including subagents and excluding fork-inherited events.
- Added optional per-model `cacheWrite` prices for usage records that report cache-write tokens.

### Changed

- A positive cache-write token count without an explicit applicable cache-write price now makes that cost unknown instead of silently using the cache-hit price.
- Show a localized loading status while the all-session daily estimate is calculated; read session logs in bounded batches while preserving deterministic pricing order.
- Bumped the billing projection state version to `7` so existing sessions are refolded under the updated cache-write pricing rule.

## [0.7.0] - 2026-10-01

### Added

- The billing row shows the Beijing date type and pricing period: weekday peak/off-peak, weekend off-peak, or a named statutory holiday.
- Added English holiday names for the English interface.

### Changed

- Statutory holidays take precedence over weekend labels; a weekend makeup workday remains a weekend off-peak day.
- Bumped the billing projection state version to `6` and pass localized holiday names to the client.

## [0.6.0] - 2026-09-29

### Added

- Added China's 2026 statutory holidays to peak/off-peak pricing. Statutory holidays on weekdays use off-peak pricing all day; weekend makeup workdays remain off-peak.
- Added a centrally maintained annual billing calendar and source records. Years without a bundled calendar continue to use weekday peak-hour and weekend rules.

### Changed

- Bumped the billing projection state version to `5` so existing sessions are refolded with the new historical holiday classification and the browser receives the required holiday date spans.

### Fixed

- Resolve the balance API key through the DSH credentials service instead of reading the private credential-file format directly. Reject invalid non-numeric balance strings instead of partially parsing them.

## [0.5.4] - 2026-09-28

### Added

- When `DEEPSEEK_API_KEY` is unavailable, read the recharge balance through DSH's `deepseekAccount` Host service. The API-key route retains priority; account tokens are neither read nor forwarded.

### Changed

- Updated the target to DSH `v0.2.0-rc.1`.
- Documented how to update a Desktop GitHub plugin by submitting the same URL again in Add Plugin and restarting Desktop.
- Recorded an observed status mismatch: pnpm may report `Done` and the installed plugin version may change even when the UI says it cannot determine which package was installed from dependency changes. Check the installed version and restart to confirm the result.

## [0.5.3] - 2026-09-26

### Fixed

- Fixed the missing balance display by using Connection's shared exact-match `/api` route, which avoids Host route registration failures from `rpc.handle()` in composed DSH profiles. The initial balance request now runs after the billing row mounts.

## [0.5.2] - 2026-09-26

### Changed

- Clarified profile-specific plugin management: Web uses CMD or PowerShell; Desktop uses the Plugins page's Add Plugin flow. Restart Desktop after a GitHub installation.

### Fixed

- Added runtime dependencies required by direct Host imports and documented the Desktop dependency difference: local `link:` installation requires dependencies in the source directory; GitHub installation lets the profile's pnpm install declared dependencies.

## [0.5.1] - 2026-09-26

### Changed

- Updated the target to DSH `v0.1.7-rc.2`, recorded that the billing row had been verified in Web, and documented installation, configuration, and restart for the separate Desktop profile.

### Fixed

- Placed the billing row on a separate second line after both native statistics items and tightened row spacing without adding background decoration.

## [0.5.0] - 2026-09-12

### Added

- Added the `deepseek-flash` model for DeepSeek-V4.1-Flash with current CNY/USD peak and off-peak prices.
- Displayed the official pricing-period labels in both locales: off-peak/peak and OFF-PEAK/PEAK.
- Added links to DeepSeek's official CNY and USD price tables and pricing regression tests.
- Added structured historical prices and announcement records for the V4 series. Old sessions are priced by each message's timestamp, providing a common data source for a future price-history step chart.

### Changed

- Updated the compatibility target to DeepSeek Harness `v0.1.5-rc.1`.
- Kept the two legacy Flash model names as aliases at the current V4.1 Flash price; the V4 Pro price remains unchanged.
- Preserved DSH's expandable native `StatsPills` and registered a separate billing item instead of replacing the native `stats` item.
- Set default Beijing weekday peak hours to the official `[9,10,11,14,15,16,17]`.
- Bumped the billing projection state version to `4` so existing sessions are refolded using historical price periods instead of one current price.
- Recorded that the plan to route Pro to Flash on 2026-09-14 was withdrawn; it does not change the price of `deepseek-v4-pro`.
- Added links to DeepSeek's Chinese and English update logs for checking price effective dates and announcement revisions.
- Saved the DeepSeek website's sidebar news index and paired Chinese and English official links for pricing-related announcements.
- Added an upstream sidebar-diff script that finds new, removed, renamed, or reordered links from the English canonical pages. Chinese links are derived from the same paths; the script does not read article bodies or modify billing data.
- Standardized the README, DEVELOPMENT, and CHANGELOG structure and added document navigation, architecture status, validation entry points, and release checks.

## [0.4.0] - 2026-09-07

### Added

- Set DeepSeek Harness `v0.1.2-rc.1` as the compatibility target; older versions are not promised.
- Explicitly supported `deepseek-v4-flash-vision-exp` at the same price as `deepseek-v4-flash`.
- Made Saturday and Sunday off-peak in Beijing time.
- Allowed `overridePricing` to add a model with a complete price table.

### Changed

- Models without configured prices now show `Cost unknown` instead of using the Flash price.
- Unknown model prices no longer hide or change CNY/USD balances returned by the DeepSeek API.
- Bumped the billing projection state version to `2`.

## [0.3.2] - 2026-09-01

### Added

- Added `scripts/reload-plugin.mjs` to reinstall a local plugin snapshot on Windows.

### Fixed

- Adapted to DSH `v0.1.1-rc.2`'s `wire.viewSchema` projection contract, fixing the missing cost/balance row.

## [0.3.1] - 2026-08-22

### Fixed

- Reset “Today” cost after the Session crosses a calendar-day boundary.
- Completed defaults and toggle behavior for pricing, currencies, and balance settings.

## [0.3.0] - 2026-08-21

### Added

- Added a CNY/USD ledger for cumulative Session cost, cost for the last Session day, and recharge balance.
- Estimated cost from model, cache hits/misses, output tokens, and Beijing-time peak/off-peak periods.
- Reused `DEEPSEEK_API_KEY` from DSH credentials and queried the official balance through Host loopback RPC, keeping the key out of the browser.
- Added price overrides, currency and balance toggles, and peak-hour configuration.

## [0.2.0] - 2026-08-21

### Changed

- Truncated cache hit rates and K/M/G token values to two decimal places instead of rounding up.
- Split the runtime summary and token ledger into two lines so key numbers remain visible.
- Added the MIT License and reorganized installation instructions.

## [0.1.0] - 2026-08-21

### Added

- Established the Cordis Host plugin and Web client bundle.
- Replaced DSH's native session statistics row through a same-name `stats` slot.
- Added initial installation, configuration, and bundle patch instructions.
