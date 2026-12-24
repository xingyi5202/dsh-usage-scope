# Development Guide

This guide records technical context, key decisions, and handoff information. Installation and configuration are in [README.md](README.md); user-visible release history is in [CHANGELOG.md](CHANGELOG.md); maintenance requirements are in [AGENTS.md](AGENTS.md).

## Current status

- Minimum required Host: DeepSeek Harness `>=0.2.1-rc.1`. The runtime actually qualified for plugin `0.9.0` is DSH `v0.2.2-rc.1` (Host protocol 4); the qualification environment used Node `v24.20.0`. The package retains the same `engines.dsh: ">=0.2.1-rc.1"` range.
- Plugin `0.10.3` passed three bounded usage and layout checks on DSH Desktop `v0.2.2-rc.5`. [Desktop validation scope](#desktop-validation-scope)
- Plugin `0.11.1` was checked on the official DSH Desktop `v0.3.0-rc.5`. Its two experimental options require DSH `v0.3.0-rc.4` or later and were validated on `v0.3.0-rc.4` and `v0.3.0-rc.5`. [Scope](#0111-host-compatibility)
- Current maintained runtime and documentation surface: **DSH Desktop**. Desktop uses the full application through Electron with its own `$DSH_HOME/profiles/desktop`, plugin package-manager state, and bundled pnpm. `dsh.client.platform: "web"` remains the Cordis client-platform identifier for the embedded renderer. Local Today uses that renderer's IANA time zone and provider-neutral Session logs, for both the DeepSeek API-key and account-login routes. Manage plugins from the Desktop app's Plugins page and configure the Desktop profile separately.
- Upstream reference: [DSH v0.2.2-rc.1 release](https://github.com/deepseek-ai/deepseek-harness/releases/tag/dsh-v0.2.2-rc.1).
- Stack: ESM JavaScript, Cordis Host/client bundles, `@deepseek-ai/schemastery`, and `zod`. The upstream documentation checker uses `marked` 18.3.0 and `parse5` 8.1.1 as development-only Markdown/HTML metadata parsers.
- The billing projection version is `stateVersion: 10`. Version 5 added statutory-holiday date spans; version 6 added localized holiday names; version 7 changed reported cache-write pricing; version 8 introduced the accepted provider-billed usage/read-model shape; version 9 refolds persisted totals with the added 2027 statutory-holiday classification; version 10 refolds retained-sample validity and reasoning-presence metadata after authoritative replacement.
- Session cost estimates cover model token usage only. Search and Fetch request fees are not included because Session records do not provide durable counts of billable successful requests. See [Search and Fetch pricing history](docs/PRICING_HISTORY.md).
- For a GitHub installation already migrated to package `dsh-usage-scope` `0.10.0`, Desktop's profile package manager installs the dependencies declared by the plugin. Restart Desktop after installing or updating. To update that installation, submit the same URL again through Add Plugin; `0.9.0` installations must follow the identity-upgrade steps in [README.md](README.md#upgrade-from-090).
- A Desktop local-directory installation is recorded as `link:` and does not install dependencies into the linked directory. Install the declared runtime dependencies in the repository before using this development path. The Desktop-bundled `dsh plugin --profile desktop` CLI can manage the reserved Desktop profile; the general public `dsh` CLI cannot.
- Package/project identity is `dsh-usage-scope`; Host and Loader ID and RPC prefix are `usage-scope`; the client module ID is `dsh-usage-scope`; locale keys use `usageScope`. The configuration fields and defaults of earlier versions and the `billingLedger` projection key remain unchanged; 0.11.0 adds the optional fields `localCache` and `readWorkers`. The current state version is listed above.
- At the 2026-11-25 migration preflight, public repository ID `1341569357` was named `xingyi5202/dsh-stats-decimal`. Read-only GitHub metadata now confirms that same ID as `xingyi5202/dsh-usage-scope`. The local `origin` is `git@github.com:xingyi5202/dsh-usage-scope.git` (SSH); the public GitHub installation URL copied from the Code menu is HTTPS, and both identify the same repository.

## 0.12.0 price history

**Route.** The view requests `POST /api/usage-scope/getPriceHistory`, registered on Connection's shared `/api` registry and validated like the other routes; the payload is not used. `priceHistory()` in `lib/pricing.js` builds the answer from the merged price table that the ledger uses and the enabled currencies: per model its periods, with the peak and off-peak prices that apply in each, the reason and source links, and the notices shown beside them. It contains no credential, Session content, path or other configuration. A peak or off-peak band is known only if it is complete in every enabled currency (`cacheHit`, `cacheMiss` and `output` valid, and `cacheWrite` valid if set), which is the rule by which the ledger prices it; otherwise it is `null` in each currency and shown as unknown. An overridden or added model has one undated period and no announcements. A notice without a price step names its model in `noteFor`.

**Prices stay out of the projection.** The `billingLedger` state, wire view and `stateVersion: 10` are unchanged. The table is fixed for the life of the Host process and is needed only while the view is open, so it is not sent with every projection update.

**Client.** The view is mounted only while shown: each opening requests the data again, and leaving the view or closing the popup cancels the request and discards a late answer. A failed, unanswered (20 seconds) or unusable answer shows a retry. A client updated before the Host has restarted gets no route and shows the same state. The charts are SVG drawn with React, and links open through the Desktop window's handling of new windows.

**Placement.** Both views of the popup are positioned from the footer and kept 12 pixels inside the window. DSH Desktop on Windows lays its 40-pixel title bar over the top of the page: a window drag row, which takes the pointer from anything under it whatever the stacking order, and the native window buttons. DSH subtracts elements portalled to the document body from drag rows on macOS only, and `no-drag` alone would leave the popup under the native buttons. `computeDetailPosition()` therefore starts the popup at least 12 pixels below the title bar, using the marker and height that the Desktop preload puts on the root element (`data-windows-titlebar`, `--dsh-windows-titlebar-height`). Without them, as in the web Host, placement is unchanged. The space is also kept in full screen.

**Limits.** Cache-write prices are not shown. The periods that start on 24 and 25 April 2026 last one day each and are at most about two pixels wide on the time axis, one in the narrow popup; the slider and the table reach each one. The 25 and 26 April periods link to the current price page because no dated announcement is recorded for them. No prices are listed for announcements before V4.

**Checks.** On 24 December 2026 the route was called on an isolated web Host of the installed DSH Desktop rc.5 with a synthetic profile and a copy of the plugin: the answer matched `priceHistory()` for the configured table, and invalid requests, a request without a session cookie and one from another origin were rejected. Route registration and external-link handling were also read in the DSH 0.3.0-rc.4 source. `tests/layout-browser.test.js` runs the real client in headless Chromium at popup widths of 600 and 320 pixels, in light and dark themes and in English and Chinese. It uses a minimal hooks runtime in place of React and DSH's token values in place of its stylesheets.

**Desktop window.** On 24 December 2026 the view was checked on DSH Desktop 0.3.0-rc.5 on Windows, in one window of about 1280 by 820 pixels, in Chinese with the light theme: it opened and showed Flash and Pro prices in CNY and USD, and period selection by slider and keyboard, scrolling, Escape and an announcement link in the system browser worked. With `deepseek-v4-pro` the popup started 12 pixels below the top of the window, and clicks on Back and Close had no effect, except in the lowest few pixels of Back.

**Title bar correction.** It was made after that check. In a repeat check on the same day in the same DSH Desktop window, the `deepseek-v4-pro` popup started below the title bar, and mouse clicks on the upper part of Back and Close worked. `tests/client-contract.test.js` checks the positions, and `tests/layout-browser.test.js` runs the real client with the title bar marker in headless Chromium. In addition, a separate application on the Electron 44.11.5 runtime of Desktop rc.5 showed the real client in a synthetic copy of the Desktop frame with the same title bar height, in windows of 1280 by 820 and 520 by 600 pixels at a display scale of 100%, in Chinese with the light theme. `WM_NCHITTEST` sent to that window returned, for the previous placement, title bar or window button codes over Back, Close and Price history, and for the corrected placement the client area at every sampled point of every control. This shows what Windows is told about a point; no mouse input was sent in that application. Full screen, other display scales, page zoom, a screen reader, macOS and Linux were not checked.

## 0.11.1 Host compatibility

**Source contracts.** The official rc.5 application archive was compared file by file with the rc.4 one. In DSH's own packages only the PowerShell tool, the terminal card that displays shell results, build identifiers and native helpers for screen and window functions changed, apart from version numbers. All packages that the plugin depends on or that the experimental options check are otherwise identical, and so is the Desktop Host entry. Some third-party packages were updated, among them `ws`, `lru-cache` and the AWS client packages.

**Experimental options.** Both require DSH 0.3.0-rc.4 or later. Each option compares the versions of the three DSH packages that it depends on with [this minimum](<lib/local-cache.js>). The cordis version is not compared, because cordis is bundled with DSH. Validated releases are 0.3.0-rc.4 and 0.3.0-rc.5; later releases are admitted without validation. On an earlier version the Host uses the standard read path, and the detail popup reports the option as unsupported. The standard path also applies when the services, the file identity or the application archive do not have the form that an option requires. Other internal DSH changes are not detected and could affect the result; disabling the option removes this dependency. Raise the minimum only for a demonstrated incompatibility. The package versions are part of the cache context, so the first calculation after a DSH update reads every log again.

**Runtime checks.** On 23 December 2026 the plugin ran in isolated real Hosts of the installed, unmodified DSH Desktop rc.5 on Windows, with the retained corpus of 398 logs. The Desktop Host entry and the web Host returned ready Session, Tree and Local Today scopes. The values were identical in all 12 runs, whatever options were set, including two control runs of the rc.4 archive on the rc.5 runtime. Single runs on a computer with four cores and eight logical processors gave these times from the first requests:

| Options | Local Today | Tree |
| --- | ---: | ---: |
| none | 18.7 s | 0.9 s |
| `localCache`, first calculation | 18.5 s | 0.8 s |
| `localCache`, after a restart | 1.3 s | 1.0 s |
| `readWorkers: 2` | 11.1 s | 0.8 s |
| `readWorkers: 4` | 11.1 s | 1.1 s |
| `readWorkers: 16` (7 processes started) | 9.4 s | 1.8 s |
| both, `readWorkers: 2`, first calculation | 11.8 s | 0.8 s |
| both, `readWorkers: 2`, after a restart | 1.0 s | 0.8 s |

Without an option, the rc.4 control needed 19.4 s on the same day. The times show the effect on this corpus and computer only. Cancelling a calculation, changing the configuration, stopping the Host and killing it left no reader process behind.

These runs and the window check below used the same reading and cache code with a check for the exact releases 0.3.0-rc.4 and 0.3.0-rc.5. The minimum-version check was validated in three further isolated Desktop Host runs with both options, two on rc.5 and one on rc.4, which returned the same values.

**Desktop window.** The official rc.5 Desktop also ran in Windows Sandbox without a network, with a copy of the same corpus. The plugin was installed with the plugin command of DSH, and both options were on with `readWorkers: 16`. Measured from the first display of the footer, Local Today took 11.9 s with an empty cache, then 1.7 and 2.9 s after two restarts, with the same amount each time. The popup reported 7 processes started and 7 with results, then that parallel reads were not needed. No DSH process was left after quitting. The update from rc.4 to rc.5 itself was not tested in the sandbox.

**Not checked.** No real account, balance or model request was made. macOS, Linux and other file systems were not checked for the experimental options.

## 0.11.0 Host compatibility

**Ordinary use.** Nothing in 0.11.0 requires a newer DSH, so `engines.dsh` is unchanged. The statements about earlier versions keep their original scope.

**Experimental options.** In 0.11.0 both take effect only with the exact DSH release that was checked, 0.3.0-rc.4; `readWorkers` also requires cordis 4.2.1. Version 0.11.1 replaces this condition with a [minimum DSH version](#0111-host-compatibility).

**Runtime checks.** On 23 December 2026 the plugin ran in isolated real Hosts of the installed, unmodified DSH Desktop rc.4 on Windows, with the retained corpus of 398 logs. The Desktop Host entry and the web Host loaded the installed package and returned ready Session, Tree and Local Today scopes. The values were identical in all nine runs, whatever options were set. Single runs on a computer with four cores and eight logical processors gave these times from the first requests, which ask for all three scopes at once:

| Options | Local Today | Tree |
| --- | ---: | ---: |
| none | 18.9 s | 1.0 s |
| `localCache`, first calculation | 18.2 s | 0.8 s |
| `localCache`, after a restart | 1.1 s | 0.9 s |
| `readWorkers: 2` | 11.8 s | 0.8 s |
| `readWorkers: 4` | 9.4 s | 0.9 s |
| `readWorkers: 16` (7 processes started) | 9.7 s | 2.3 s |
| both, `readWorkers: 2`, first calculation | 11.8 s | 0.8 s |
| both, `readWorkers: 2`, after a restart | 1.0 s | 0.9 s |

They show the effect on this corpus and computer only. Here more than four processes brought nothing more and delayed Session and Tree. No real account, balance or model request was made. macOS, Linux and other file systems were not checked for the experimental options.

## 0.10.4 Host compatibility

DSH `v0.3.0-rc.4` changes the official API-key provider's active and configurable labels from `DeepSeek` to `DeepSeek API`. The Host accepts either exact pair with the existing provider ID, settings namespace and empty settings path. Mixed, missing and duplicate declarations fail before credential resolution. Session selection, endpoint validation, credential reference, generation fencing and the separate account route remain unchanged. The new DSH `deepseekAuth` service serves connected request authentication. This patch retains the existing Host credential service and fixed balance destination without adopting another credential kind or fallback.

The targeted routing checks use synthetic credentials and responses. An isolated installed rc.4 Host loaded the candidate, returned ready Session, Tree and Local Today scopes and a daily result, and returned `no-account-session` for balance. The web renderer loaded the candidate entry. An open-session rc.4 Desktop footer, layout and switch were not observed. Real-account balance and broader runtime qualification remain open. No real model or balance request was made. Synthetic client tests cover layout, switching and publication while balance is pending.

The rc.4 PERF01 comparison used isolated copies of the retained 398-log corpus and fresh processes. Candidate Tree and Local Today published at 21.19/25.34 s and 29.61/33.29 s across two runs, versus baseline 18.72/19.85 s and 26.75/27.79 s. Session published at 0.74/0.82 s versus 0.72/0.82 s. A reverse-order control gave candidate/baseline Tree 17.81/16.20 s and Local Today 25.13/23.11 s. Identical baseline code under two labels varied more, at Tree 24.23/17.28 s and Local Today 32.03/24.62 s. CPU and memory varied across runs. All outputs matched after excluding generation timestamps, and observation ownership and counts matched. These measurements do not establish the absence of a slowdown. The changed balance-route label check was outside the measured usage path. The historical 0.10.3 measurements below retain their original scope.

## 0.11.0 usage refresh

Multi-stored aggregates require a fresh authoritative DSH metadata listing after discovery. If that listing is unavailable or cannot cover the contributing stored revisions, the aggregate is unavailable. A single stored contribution can use its own revision check. Live ownership and sequence are checked again after awaited work. The listing is the observable source cut; later external writes are outside that observation. Cold Tree and Local Today still require source reads and may exceed one second.

A source can change between its read and this check. DSH does so itself when Desktop restores its open Session after a restart: it appends an event to the stored log and makes the Session live while the first usage requests read it. The check rejects that result. The Host then reads again within the same request, at most three times after 100, 400 and 1,200 milliseconds, instead of leaving the scope unavailable until the client's next refresh a minute later. Logs that did not change keep the folds of the earlier attempt, bound to the same source proof. A source that keeps changing and a cancelled request still end as unavailable. Local Today alone makes no further attempt while a log that did not change cannot be read, because it needs every log. If no attempt completes a request for several scopes, it returns the last result that passed the check. The request deadline is unchanged.

## Experimental Local Today restart cache

`localCache` is off by default. [The README](README.md#experimental-local-today-options) describes its use. It lets a new Host process reuse the Local Today contribution of a Session log whose bytes have not changed. The Local part of combined requests and the retained daily route use it too. Session and Tree never do.

~~~yaml
localCache:
  enabled: true
  sourceRoot: <absolute Session log directory>
  cacheDir: <existing absolute directory outside sourceRoot>
~~~

Both paths are required, must be absolute, must exist and must not overlap. A path that is itself a link or junction is refused. The usage detail popup shows whether the cache is on or what keeps it off, also when `sourceRoot` is not the Session log directory of the running profile. A value of the wrong type is a configuration error for the whole plugin. DUS never creates either directory and has no automatic location. This setting has been exercised only with synthetic logs and an isolated corpus.

- **Source binding:** DSH defines `revision` only within one persistence instance and `location` only as diagnostic metadata, so neither is compared across processes. The JSONL provider of DSH 0.3.0-rc.4 and 0.3.0-rc.5 builds its revision from the file's device, inode, size, modification time and change time. [The cache module](<lib/local-cache.js>) opens the listed path and requires the open file to have exactly that identity before and after hashing. This shows, again in every process, which file the listing row describes. Only then does an equal SHA-256 content digest select a saved row. A provider with another revision form, a historical or SQLite record, a link, an extra hard link or a path outside `sourceRoot` uses the ordinary DSH read. A live Session is always read live.
- **Bytes only:** DUS streams log bytes into the digest and does not parse or keep them. DSH still validates and interprets every log without a matching row. The existing fresh-listing and live-sequence checks still decide whether a Local total can be published.
- **Stored data:** One checksummed JSON file per `sourceRoot`, at most 4,096 rows and 4 MiB. A row holds a hashed key, the content digest and size, the date and time zone, the daily cost and token totals, validity flags and the earliest/latest usage time. It holds no Session ID, path, model, provider, prompt or lifetime total.
- **Invalidation:** The file is ignored after a change to any JavaScript file under `lib`, Node/ICU/time-zone data, any DSH package name, version or scope, the registered message projections, currencies, peak hours or price overrides. The plugin entry records the identity of those files while it is evaluated. If they differ from the first record in the same process, were replaced before the first calculation, or changed after the process started, the cache stays off until DSH restarts, because the running code may not be what is on disk. Once taken, the digest is kept: it describes the running code. DSH does not list this plugin in its package table, so the plugin version alone would not detect an update. A row saved for another day or time zone is used only when its usage time range cannot touch the requested day.
- **Saving:** Rows are written in the background after the calculation ends, through a private temporary file and an atomic rename. Each row is proved against its own file, so an interrupted scan keeps the logs it finished. There is no lock: Hosts sharing a root can replace each other's rows, which costs later reads and never changes a value. Damaged, oversized or unwritable storage means ordinary DSH reads. So does storage that does not answer within 2 seconds, or logs not matched within 15 seconds in total. That wait happens at most once each time the plugin starts, which includes a configuration change: later calculations match only logs that background saving has already hashed. Saving skips a log that takes longer than 15 seconds until its revision changes or the plugin starts again. A store write that never answers has no time limit; it delays no request, but nothing more is saved until the plugin starts again. After teardown no new rename starts.
- **Limits:** Like DSH's own revision, the file identity cannot show a rewrite of equal length within one file-system clock tick; DSH only appends to these logs. Plugin files replaced by a rename or a timestamp-preserving copy in the moment between their first loading and evaluation are not detected. The first calculation is not faster, and it adds a background hash of the corpus. Every restart still hashes all matching logs. A DSH package edited in place without a version change is not detected. The checksum detects damage, not deliberate edits by the same user. Only Windows/NTFS with DSH 0.3.0-rc.4 and 0.3.0-rc.5 has been checked. Unless `dsh-session`, `dsh-session-data-persisted` and `dsh-session-persistence-jsonl` all have version 0.3.0-rc.4 or later, the cache stays off and leaves its file alone.

## Experimental parallel reads

DSH decodes and validates a stored log on the thread that opens it. Without folds in memory, a Local Today over many logs is therefore limited by one core, and more concurrent reads on the Host thread do not help. The option `readWorkers` lets a large calculation use 2 to 16 extra processes. The default 1 means that the Host reads alone, because a single extra process would only move the work; 0 means the same:

~~~yaml
readWorkers: 2
~~~

- **What a reader does:** [The reader process](<lib/session-worker.js>) runs the Host's own executable as Node. It mounts the Host's own cordis, session store, session data and JSONL persistence packages over the same root and opens each log with the public `sessionData.open(id, { mode: "read" })`. DSH still locates, decodes and validates every log. The reader runs the same [fold](<lib/session-usage.js>) as the Host with a price table merged from the same settings, and returns only its result, the header fields to compare and the names of the files it loaded. Its environment holds none of the Host's variables except the standard ones that Windows programs always get, such as `PATH`, `TEMP` and `USERPROFILE`. It takes no lease and writes nothing.
- **Why processes:** V8 may abort the whole process when one worker thread needs more memory than its limit. A stored log of a few kilobytes can decode to more than a gigabyte, so its size does not protect the Host. An aborted reader process leaves the Host running.
- **What the Host keeps:** The listing, live Sessions, header comparison and the decision to publish. A total is published only if a fresh listing after all reads equals the one before them, as for the Host's own reads. Revisions are not compared between processes. Session and Tree never wait for a reader.
- **When readers are used:** Only for at least two current-format JSONL logs of together at least 64 MiB under one root that are neither in memory nor in the restart cache. [The Host side](<lib/parallel-read.js>) requires the session packages of DSH 0.3.0-rc.4 or later, installed with DSH rather than by a profile. The live services must be direct instances of the classes in those package files, without replaced methods.
- **Same code:** DSH has to run from its application archive (`app.asar`), as installed with DSH Desktop. The Host records the identity of that file once, when the plugin is first applied in its process. A reader's answer counts only if the archive still has that identity and the reader loaded nothing from outside it, apart from DUS. File times alone would not suffice, because Windows can keep them when a file is copied or a directory is renamed. DUS files must be the ones that the Host loaded and older than the Host process, so after an installation or update readers start only once DSH was restarted. The same holds after `readWorkers` was changed from 0 or 1 to a higher number, and after the first recording failed.
- **Fallback:** The Host reads a log itself if a reader fails on it, returns another header or path, runs out of memory, or finds an event type that a registered message projection interprets. A corrupt log is thus always judged by the Host.
- **No idle waiting:** The Host leaves the logs to the readers only while they make progress. Once a reader holds one log for 2 seconds, ends early, or the calculation is 10 seconds old, the Host also reads every log that has no answer yet, as it does without readers. The answer that arrives first counts. Readers then continue from the other end of the list. A reader that holds one log for 15 seconds is ended. While the Host reads large logs itself, its other requests are slowed as without readers.
- **Number:** `readWorkers` is an upper limit, and 16 is the highest value that the configuration accepts. Each calculation starts at most one process fewer than the computer has logical processors, and only as many as fit into the free memory at 512 MiB each after 1 GiB is left aside. If fewer than two remain, the Host reads alone. The usage detail popup shows three numbers for the last calculation with readers: the configured limit, the processes that were started, and those that returned a result that the Host accepted. If none did, it shows why.
- **Lifetime:** Only one calculation at a time uses readers; others read on the Host. Readers start with their calculation and end with it, on cancellation, when the plugin stops, or when the Host process is gone.
- **Limits:** Each reader adds memory while it runs, and total CPU use is higher. Logs that no reader can finish make the calculation slower than without readers, because the Host starts them up to 2 seconds later and shares the processor with the readers: 46 instead of 40 seconds in a test with three logs of 3 million events each. A calculation that already needs almost the whole 55 seconds can thus still become unavailable. DSH installed as npm packages uses no readers. An archive that was replaced between the start of the Host process and the first application of the plugin, with old file times, or a DSH class whose methods were replaced inside the running Host is not noticed. Checked only on Windows with DSH 0.3.0-rc.4 and 0.3.0-rc.5 and an isolated corpus.

## 0.10.3 scope loading (PERF01)

On 4 December 2026 the Owner accepted the serial implementation of `DUS-PERF-01` / `PERF01`, frozen at tree `d18f9ac309c8693c206cfc4341cc89bc5c015a21` against baseline commit `6d422660a35f186a14999eed9338b2bd6e33b194`. It was integrated locally into 0.10.3. The acceptance covers that exact source and retains the limits of the independent review and Desktop checks below.

### Observation ownership and independent scopes

- The [Host](<lib/index.js>) reads both the coordinator and eligible descendants with the public `sessionQuery.observeSession(id, { projectionMode: "none", signal })` API when present. It validates the returned Session identity and inherited-event boundary, folds while owning the lease, and releases before descendant discovery or another serial read. Exceptions during extraction/folding and observations arriving after abandonment have explicit disposal paths. A legacy `readSession(id)` fallback is used only when the observation method is absent, never after an observation error. The inspected rc.5 observation path avoids the metadata-list preflight performed by each `readSession` call.
- Session-only requests do not resolve the subagent service, enumerate membership, read descendants, or enumerate Local Today. Tree-only requests own a separate root cut and use only authoritative `subagents.listDescendants` membership. Full and combined selections keep their existing response shapes and reuse one root cut within that request. Seven exact nonempty scope selections have separate result caches/flights; a force invalidates relevant overlapping legacy combinations without coupling the independent Session and Tree singletons.
- The [client](<lib/client.js>) schedules and publishes Session, Tree, and Local Today separately, including value, loading, error, revision, and entry fences. Session can publish while Tree discovery or a child is pending. The explanatory Tree total uses the Tree response's own cut, not an equation involving a separately published Session value. Local Today remains shared by date/time-zone/revision across mounted roots. Date, time-zone, removal, generation, and late-result protections remain in place.
- Local Today still enumerates the complete current local corpus and folds child-owned events in batches of four. Combined requests may reuse request-local folded aggregates, never borrowed observations or events. There is no persistent plugin ledger or long-lived cross-request snapshot cache. Usage caches retain their one-minute TTL, force debounce remains two seconds, and the Host/client deadlines remain 55/60 seconds. Unsupported cancellation is raced at the consumer; a retry need not wait for abandoned I/O. This cannot force a cancellation-ignoring provider to stop doing work.

### Isolated performance measurements

The producer ran ten fixed measurements on the same 398 Session logs using installed 0.2.2-rc.5 Session services in isolated processes. Six runs exercised the client scheduler, parser and Host with Local Today running. Four measured Tree alone on the Host. In the two concurrent baseline runs, Session and Tree published together at 36.504 s and 37.573 s. In the paired serial runs, Session first published at 1.120 s and 0.739 s, and Tree finished at 21.191 s and 16.714 s, respectively. Billing and validity matched across the comparable workloads. These timings apply to this corpus with fresh process and plugin caches. File hashing warmed operating-system pages, metadata-list time was included in read time, and whole-workload resource measurements included Local Today.

The accepted implementation reads descendants serially. Reading two at a time shortened Tree completion but slowed Local Today and increased whole-workload completion time by about 2.35% and 1.52% in the paired runs. Both rounds favored serial reads under the predeclared selection rule. All ten outcomes were retained. No revision discard or retry occurred during these measurements.

The producer recorded 446 passing tests, including the synthetic browser fixture. A separate 55-second deadline probe used a synthetic observation provider that ignored cancellation. The independent source and contract review returned **SCOPED PASS** with no new concrete product finding. Its own suite run had 391 passes, one test file that could not load because `marked` was missing, and three environment skips. Its 116 additional synthetic Host cases passed.

### Desktop validation scope

Three scenarios passed on a running DSH Desktop `0.2.2-rc.5` using the serial tree later accepted by the Owner.

1. In the original Session, a UI sample taken 1.425 s after selection showed the Session amount while Tree and Local Today were still pending. All three displays subsequently matched their corresponding Host results. The exact publication time fell between UI samples. The live Tree had complete membership, so partial-tree display has no live observation from this Session.
2. Switching Sessions during an outstanding Tree read cleared the old amounts. Subsequent observations showed the second Session's own values, and reopening the original Session succeeded. This exercised one real context switch. Revision races and time-zone changes have regression-test coverage.
3. The blank landing screen had no billing footer. The Owner sent one ordinary first request and saw the billing area span the input card before native statistics appeared. That interval has no captured frame or pixel measurement. After the reply, Desktop observations showed the native statistics and context meter above the billing rows, with two columns at normal width and one column at narrow width.

The deployed renderer bundle contained the entire accepted client byte-for-byte. Host evidence consists of the active process, its resolved source and on-disk digest, and responses specific to the split scopes. A digest of the evaluated Host module was unavailable. The Host process changed before the scenarios for an unknown reason, and its identity and source were rechecked during them. On restoring the validation profile, the required settings and both locks matched their original bytes. One generated pnpm cache had a different digest.

A subsequent activation check from the real workspace confirmed the deployed client and a successful Host response for each of the three usage scopes. The rc.5 runtime evidence covers these scenarios and activation. General rc.5 runtime qualification, including the credential and balance-provider matrix, remains open.

## 0.10.3 usage correctness and recovery

Membership completeness and the validity of observed contributions are independent. `tree.pricingKnown`, `tree.usageKnown`, and `tree.status` retain their root-inclusive meaning. `tree.observedPricingKnown` and `tree.observedUsageKnown` describe the contributions actually read, while `tree.subagentsAggregate` has descendant-only `pricingKnown`, `usageKnown`, and `status`. The client uses descendant validity for compact, detail, and ARIA output. Incomplete membership can coexist with unknown observed cost; only a complete empty membership produces `Not used`.

Session, Subagents and Local Today each refresh after usage changes and Session removal. Event bursts force fresh Host reads instead of reusing the one-minute cache. Mounted roots share a pending Local Today request for the same date, time zone, and local usage generation. The client clears obsolete daily values at a date/time-zone change and discards results from an older context or generation. Displayed usage retains a 60-second polling fallback; balance and the retained legacy daily task keep their five-minute interval.

Host usage work has a 55-second deadline inside the existing 60-second usage RPC deadline. Each usage part owns keyed flights, bounded cache publication, and waiter cancellation. A forced refresh supersedes the corresponding flight without waiting for a stuck dependency; cancellation of the last waiter releases that flight. The Host races unsupported cancellation paths rather than inventing a `readSession` signal argument, and disposes observation leases acquired before or after a deadline, abort, malformed result, or exception. These bounds apply to usage reads only; balance deadlines and provider routing are unchanged.

State version `10` keeps reversible counts for retained incomplete, unpriced, and unreported-reasoning samples. Replacing a sample removes its old validity contribution before adding the authoritative one. A retry or an earlier completed step remains additive, and malformed events or numeric overflow remain explicitly fatal. Internal counters stay on the Host; the wire adds `usageKnown` and `reasoningReported` so validity-only recovery can refresh the display even when money is unchanged. The existing projection registry refolds events when the state version differs; the historical 0.9.0 fixture remains at its original version `8`. Restart Desktop after an update.

The original billing and recovery regressions were tested offline. The later Desktop run exercised one switch with a Tree request still outstanding.

### New-Session dock sizing

At exact DSH rc.5 commit `9c2670d3bce5275e0d1610272958121af87787bb`, [InputBar.module.css](https://github.com/deepseek-ai/deepseek-harness/blob/9c2670d3bce5275e0d1610272958121af87787bb/packages/client/ui-conversation/src/client/skeleton/InputBar.module.css) centers its dock as a column-flex child and gives it only `max-width:100%`. With no native statistics, the plugin's `container-type:inline-size` child cannot supply the intrinsic width that the auto-sized dock previously relied on. The existing presence-scoped adapter now gives the dock `width:100%`, `min-width:0`, and the same `--dsh-composer-card-max-width` cap as the input card (falling back to `100%`). The cap also keeps a wide conversation column from making the billing row wider than its input card. Native order, internal containment, wrapping, and the 400px breakpoint remain unchanged; the selector ceases to match when the plugin is removed.

`tests/layout-browser.test.js` renders the actual billing component/CSS with synthetic projection values and the pinned rc.5 parent geometry. It prepares 336 combinations of main/embedded geometry, widths around the measured breakpoint and the card cap, English/Chinese labels, loading/zero/unknown states, and native-statistics availability. It also checks native ordering, removal/reinsertion, an unaffected peer dock, and a negative control using the prior dock rule. This is a browser fixture, not a running Desktop instance. Run `node --test tests/layout-browser.test.js`; set `DUS_BROWSER_EXECUTABLE` to an existing Chromium-family executable if auto-discovery cannot find one. The runner uses a fresh temporary profile, adds no package dependency, and retains its generated page/results in `.work/`. With no usable browser it explicitly skips rather than claiming layout validation. `DUS_LAYOUT_FIXTURE_ONLY=1` generates the self-contained page for a local manual browser run; its summary and measured JSON remain visible in the page.

The original dock producer could generate the fixture but had no local browser. The later PERF01 production run executed all 336 synthetic layouts and passed 2,468 assertions. The running Desktop supplied separate observations at normal and narrow widths. [Desktop validation scope](#desktop-validation-scope)

## 0.10.2 calendar maintenance

The bundled calendar now covers 2026 and 2027. The new annual data changes 2027 holiday weekdays from the unknown-year weekday fallback to all-day off-peak pricing. A user may install this release after events on those dates have already been persisted, so `billingLedger` advances from state version `8` to `9` to request a full refold from Session events. The state and wire schemas, projection key, public configuration, model rates, and balance routes are unchanged. Existing 2026 classifications are unchanged. The saved 0.9.0 fixture retains its original state version `8`; tests rebuild its events at the current version before continuing the Session.

The [DSH v0.2.2-rc.1 projection registry](https://github.com/deepseek-ai/deepseek-harness/blob/66491b05e3f05ad35bcdd4f6cd7ed26041d9e3db/packages/session/session-projection/src/index.ts) rejects checkpoints with a different `stateVersion` and rebuilds from `init` plus Session events. Retain the documented Desktop restart after updating; this patch does not add a separate data-migration mechanism.

Both Host pricing and client holiday labels use the annual data through the shared calendar entry point. The calendar has no runtime network lookup, and unsupported years keep the weekday/weekend fallback. See [calendar sources and maintenance](docs/BILLING_CALENDAR.md). This change adds no DSH runtime qualification.

## 0.10.0 identity migration

The 0.10.0 release changes package and plugin-owned runtime identities only. The bundle registers Host/Loader ID `usage-scope` and package `dsh-usage-scope`; the browser module ID and plugin metadata use `dsh-usage-scope`; the locale namespace is `usage-scope` with `usageScope.*` dictionary keys; the dock item is `usage-scope-billing`; DOM attributes use `data-usage-scope-*`, CSS uses `dsh-us-*`, and the authenticated RPC paths/methods use `/api/usage-scope/*` and `usage-scope/*`. The public configuration keys/defaults, projection key `billingLedger`, wire/state shape, and state version `8` are retained, so 0.9.0 Sessions continue to use the same projection identity and event fold.

### Desktop package-manager contract

The local Desktop application inspected for this release is DSH `v0.2.2-rc.5`, and its bundled `@deepseek-ai/dsh-plugin-manager` is also `0.2.2-rc.5`. This inspection verifies package-manager behavior only; it does not qualify DSH `v0.2.2-rc.5` as a plugin runtime.

- A Desktop package removal deselects the bundle and unloads its contributions before `pnpm remove`. Separately, disabling an individual Plugin row can add `disabled: true` to the last matching profile override. Package removal preserves the rest of the profile patch and user settings, but a failed removal can leave completed selection or dependency changes in place.
- Adding or enabling a new bundle appends it to ordered `dsh.profile.bundles`; that can change precedence for overlapping bundle patches. A rename migration must keep exactly one package and preserve the intended bundle order.
- The Desktop-bundled CLI uses its bundled pnpm and can manage the reserved `desktop` profile. It reconciles `dsh.profile.bundles` after successful dependency operations. The standalone public `dsh` CLI does not manage that reserved profile.
- The installed Desktop recovery action named **Disable third-party plugins** is destructive to the profile patch layer: the inspected implementation renames the whole `cordis.patch.yml` to a timestamped `.bak-*` path and rewrites the selected bundle list to shipped defaults. It is not a package-upgrade or identity-migration path.
- A `0.9.0` profile needs targeted package, bundle, lockfile, module-link, and Loader/name changes. Preserve the option values in the existing `cordis.patch.yml` entry; changing only the package name does not retarget a profile override from `stats-decimal` to `usage-scope`.

The release's local replacement disposition is recorded in [GOVERNANCE-ADOPTION.md](GOVERNANCE-ADOPTION.md). It does not change shared SEG policy or authorize remote publication.

## Shared governance adoption

The consumer declaration in [GOVERNANCE-ADOPTION.md](GOVERNANCE-ADOPTION.md) identifies SharedEngineeringGovernance v1.6.0 at commit 6dc403557d8bae60ba97a51d5e24089a555a96af and links the exact [shared-governance entry](https://github.com/xingyi5202/SharedEngineeringGovernance/blob/6dc403557d8bae60ba97a51d5e24089a555a96af/governance/shared-governance.md). The pin takes effect after Architecture accepts the exact frozen DUS candidate and it is integrated into main. Until then v1.5.0 remains effective. The declared scope includes applicable failure classification, tooling integrity and timeout validity alongside observed-effect recovery, consumer admission and resource reuse. The 2026-12-19 pointer synchronization is authorized non-release maintenance. The package and README snapshot remain 0.10.3, with no change to Product behavior or qualification. [GOVERNANCE-CANDIDATES.md](GOVERNANCE-CANDIDATES.md) remains the non-authoritative register.

This adoption changes no DSH runtime, pricing, or release qualification.

## 0.9.0 architecture and qualification (historical)

The detailed 0.8.x architecture notes below are retained as historical context. Where they conflict with this section, the 0.9.0 architecture description supersedes them. Later changes, including the current projection state version, are recorded in Current status and the version-specific maintenance sections above.

- **Projection lifecycle:** plugin activation awaits asynchronous `sessionProjections.register` and publishes consumers only after registration; the projection disposes through its returned handle. The 0.9.0 release used `stateVersion: 8`.
- **Session accounting:** the Host folds own provider usage events only (`event.seq >= inheritedEventCount`), covering assistant messages, attempts, stream fallback/replacement, retry additivity, and model/provider attribution. Fork-inherited prefixes are never billed to the child.
- **Tree accounting:** authoritative membership comes from DSH `subagents.listDescendants`; Coordinator Direct and descendants are aggregated separately, and Tree = Direct + Subagents Aggregate. Partial, unknown, corrupt, and unavailable membership remain truthful.
- **Primary UI:** compact scopes are Session, Subagents, Local Today, and Balance. Subagents uses `tree.subagentsAggregate` money/tokens only; Tree Total is explanatory. Compact is 2×2 on ordinary desktop and 1×4 when genuinely narrow; the query container is plugin-owned.
- **Detail UI:** accessible popup with two-column desktop layout, per-card label-left/value-right rows, per-scope cache hit, sequential token rows, grouped integers, and reasoning presence semantics. Ready status is omitted; partial/unknown/unavailable remain visible.
- **Local Today:** independent progressive scope keyed by client date/time zone, using `sessionQuery.observeSession` when available and `readSession` otherwise. It excludes inherited prefixes, preserves unknown pricing, and does not block Session/Subagents.
- **Balance:** independent scope with provider/source identity, truthful available/unavailable states, and no fabricated zero. Balance is never cumulative/today accounting.
- **Phase 5 qualification:** runtime-qualified on DSH v0.2.2-rc.1; exact Provider D reconciliation passed with the entire residual bounded to the auxiliary provider-backed session-title request outside accepted Session usage events.

## Compatibility qualification

- The minimum is the earliest qualified Host contract required by the plugin, not the latest tested DSH version. The pinned [plugin-compatibility implementation](https://github.com/deepseek-ai/deepseek-harness/blob/687f282e8625c6b8d11ff58211a90524be2e4317/packages/boot/app-boot/src/plugin-compatibility.ts) uses `semver.satisfies(runtimeVersion, range, { includePrerelease: true })`; when `engines.dsh` exists, it decides alone and DSH peers are ignored. Under that exact predicate, `>=0.2.1-rc.1` rejects `0.2.0-rc.2` and `0.2.1-rc.0`, and admits `0.2.1-rc.1`, `0.2.1-rc.2`, later RCs, stable `0.2.1`, and later versions. This is permission to load, not a claim that future DSH versions are runtime-qualified; no DSH peer dependency is added.
- DSH `v0.2.2-rc.1` is the runtime actually qualified for 0.9.0. Historical 0.8.5 Gate B1 RC1 and later 0.8.6 RC2 observations remain applicable only to their original tested scopes. Later versions admitted by the range are not automatically qualified. Raise the minimum only when a required Host capability is introduced or an actual incompatibility justifies excluding an earlier version. For the three 0.10.3 checks on rc.5 and their limits, see [Desktop validation scope](#desktop-validation-scope).
- Historical 0.8.5 Gate B1 accepted RC1 source, regression, and isolated synthetic usage/UI qualification. That runtime check exercised candidate loading, a valid usage-bearing persisted Session, billing projection, authenticated daily-cost RPC, and plugin disable/re-enable/restart. Balance-provider runtime behavior, real inference or credentials, normal-width browser layout, and graceful shutdown were not established by that qualification.
- The older DSH `v0.2.0-rc.2` source-contract and regression checks were accepted, but runtime qualification remained **NOT TESTED**. During that historical qualification, [an upstream report](https://github.com/deepseek-ai/deepseek-harness/discussions/8257) raised a possible publication gap for `@deepseek-ai/dsh-client-ui-settings-account@0.2.0-rc.2`; local registry access was inconclusive. This does not assert the package's current registry status and is not a current 0.9.0 release gate.

## Architecture and data flow

1. The Host-side `billingLedger` folds usage events from `assistant/message`.
2. `lib/pricing.js` selects the model price effective at the event time, then calculates cost from cache buckets, output tokens, and the Beijing-time peak/off-peak period. `lib/billing-calendar/` provides the single annual statutory-holiday calendar. Weekends are checked first; statutory holidays on weekdays also use off-peak pricing.
3. The projection's `wire.viewSchema` sends cumulative cost, enabled currencies, pricing settings, and holiday spans with Chinese and English names to the Desktop client. It retains its Host-local `today` field as a change signal; the displayed current-session daily amount comes from the client-time-zone session-log scan described below.
4. The Desktop client preserves DSH's native `StatsPills` and registers a separate billing item in `conversation.composer.dock`. `ContextMeter` is a later sibling of the dock slot. When billing is enabled, the client permits the shared footer to wrap and places the plugin compact footer below the native statistics items. The footer is a plugin-owned responsive container: 2×2 at ordinary desktop widths and 1×4 when genuinely narrow.
5. Balance uses DSH Connection's shared exact-match `/api` route. With `balance.enabled=true`, the Desktop renderer sends only its Session ID. The Host reads `sessionController.projections({ sessionId }, signal)` without activating an Agent, then follows `modelSelection.next`, `lastUsed`, or `agentDefaultModel.currentSelection()` for a new Session. It dispatches only to that provider: `deepseek-account` uses DSH's account service and sums its recharge and bonus wallet arrays per currency; `deepseek-official` is eligible only when DSH's active provider directory and settings descriptor identify the official adapter and its effective Messages endpoint is exactly `https://api.deepseek.com/anthropic`. A single redacted Host settings snapshot supplies both `baseURL` and `apiKeyEnv`; when `baseURL` is unset, `DEEPSEEK_BASE_URL` is read from DSH's immutable launch-environment snapshot, then the pinned public default applies. The Host resolves that exact credential reference through DSH credentials and calls only the fixed `https://api.deepseek.com/user/balance` URL with `redirect: "error"`; the official route returns `total_balance`, including unexpired grants and top-ups. Custom gateways, unreadable configuration, and unknown selections stop before credential resolution or network access. Provider presence and credential availability never select a provider. Route and settings update notifications plus a post-response snapshot reject in-flight results from a changed route. DSH owns account tokens and API-key storage; no credential reaches the Desktop renderer.
6. The client-time-zone usage estimates use separate Session, Tree, and Local Today requests. Session folds only the requested root; Tree folds its own root and authoritative descendants. Local Today uses the complete live-preferred corpus with reads in batches of four, folded in deterministic session/event order. Where supported, the Host uses `sessionPersistence.list` and the live store for metadata, then `sessionData.open` in read mode for validated stored logs. It checks stored contributions against a fresh common listing after reading. Live logs use their attached object and sequence. A bounded priority queue keeps stored opens and reads together, gives Tree priority over Local work and reserves an independent lane for Session requests. Missing capabilities fall back to owned `sessionQuery.observeSession` with no projections, or detached `readSession()` when observation is absent. Their fold is authentication-independent and covers provider-neutral messages, attempts, streams, replacements, and retries, so API-key (`deepseek-official`) and account-login (`deepseek-account`) sessions use the same aggregation. The client sends its current IANA time zone (UTC if unavailable) and `sessionId` in the Connection RPC payload; the Host validates the zone and filters events by that calendar date, including daylight-saving transitions. Combined/full and retained daily RPC response contracts remain available; other sessions' individual totals and raw events remain Host-private. Usage refreshes after projection changes, local midnight, and `api-session/removed`, coalescing usage bursts for up to 300 ms from the first event and retaining a 60-second fallback. Supported services revalidate bounded detached per-Session folds by source identity and revision or live sequence, sharing concurrent work. The exact-selection result cache is used for the compatibility fallback. Forced reads supersede the relevant older flight; independently displayed Session and Tree do not share a flight or publication barrier.
7. One client-side timeout scheduler serves the balance and daily refresh jobs plus the period-label clock. Balance and usage costs start immediately. Displayed Session/Subagents and Local Today scopes use a 60-second fallback; balance and the retained legacy daily task use five-minute fallback intervals. Transient Session-selection, RPC initialization, and account-service errors get at most two short balance retries before returning to that interval. The period label is checked at each Beijing hour boundary and on initial render. Local midnight requests fresh daily estimates for mounted Sessions. The label classifier always reads the current `peakHours` and holiday data; the hourly schedule does not encode pricing rules. Peak/off-peak price calculation continues to use Beijing time regardless of the daily display time zone.

The 0.11.0 usage-latency work retains bounded, detached per-Session folds in the Host. Stored folds require an equal revision from the same persistence instance and Session; live folds require the same attached object and sequence. A live append reads only the new range. On the supported rc.4 service shape, Tree reads the parent-owned subagent catalog through public projection APIs, using the same validated stored data as the usage fold on a cache miss. The full projection must succeed on that path, as in DSH discovery. Cached checkpoints take precedence, and catalog, registration, source and live ownership are revalidated before publication. Uncertain or unsupported cases use DSH's listDescendants. Multiple stored contributions require a fresh common listing. A day or zone change can reuse a zero daily total only when the verified event time range is outside that day. Usage bursts coalesce for up to 300 ms. Cold reads can still require full log validation, particularly for Local Today. Cancelled uncooperative reads are bounded; if the allowance is exhausted, affected requests report unavailable.

Balance is not written to the Session. Session logs reject unknown event types, and the projection already provides the session totals; the plugin therefore does not append custom balance events.

## Code map

- `lib/index.js`: Host plugin, configuration schema, `billingLedger` projection, session-query aggregation, Session Controller provider resolution, and the balance, usage, and price history RPC routes.
- `lib/client.js`: responsive Usage & Billing footer, accounting detail popup and its price history view, progressive Session/Subagents/Local Today/Balance state, localization, and Balance polling.
- `lib/usage.js`: shared provider-usage normalization/fold for messages, attempts, streams, retries, replacement, inherited-prefix filtering, and reasoning presence.
- `lib/session-usage.js`: The pure fold of one Session into cost and tokens, shared by the Host and its reader processes.
- `lib/parallel-read.js`, `lib/session-worker.js`: Experimental, default-off [parallel reads](#experimental-parallel-reads).
- `lib/local-cache.js`: Experimental, default-off [Local Today restart cache](#experimental-local-today-restart-cache).
- `lib/pricing.js`: Historical price periods, announcement archive, price overrides, cost calculation, price history data, and Beijing-time peak/off-peak classification.
- `lib/billing-calendar/index.js`: The single program entry point for annual statutory-holiday data and Host date queries. `2026.js` and `2027.js` contain their respective complete official holiday spans.
- `docs/BILLING_CALENDAR.md`: Holiday-pricing evidence, calendar sources, missing-year fallback, and annual maintenance.
- `docs/PRICING_HISTORY.md`: Historical pricing evidence, timestamp precision, and announcement revisions.
- `docs/DEEPSEEK_NEWS_INDEX.md`: Chinese and English official news links because the official site has no single news index.
- `docs/localization-manifest.json`: Translated-document mapping, snapshot version, and release synchronization rules.
- `cordis.patch.yml`: Cordis bundle registration entry.
- `package.json`: Host runtime dependencies and the development-only Marked GFM lexer and parse5 fragment parser used by the upstream documentation checker. A Desktop local `link:` installation requires runtime dependencies in the linked source directory; a GitHub installation lets the Desktop profile's pnpm resolve and install them.
- `scripts/reload-plugin.mjs`: Legacy helper for profiles managed by the standalone public `dsh` CLI. It uses a `file:` source spec, does not access Desktop's reserved profile, and does not migrate the old 0.9.0 package or profile IDs. Use the Desktop manager for the release migration.
- `scripts/check-deepseek-docs.mjs`: Compares official News entries, dated English updates, normalized English/Chinese token prices, Search/Fetch request prices and server-side billing direction/effective time, plus the existing navigation baseline. Token prices and navigation continue to come from the human-readable HTML pages; Search/Fetch fees and policy come only from their linked Markdown editions.
- `scripts/check-language-policy.mjs`: Checks English engineering prose while respecting documented localization, source-data, and example exceptions.
- `README.md`, `README.zh.md`, `CHANGELOG.md`, and `AGENTS.md`: User instructions, the Chinese release-scoped README snapshot, release history, and repository maintenance rules.

## Contracts and key constraints

### DSH projection contract

- Internal state includes `cumulative`, `today`, `todayStamp`, and `pricingKnown`.
- The client view includes `enabled`, the non-sensitive `balanceEnabled` feature flag, `currencies`, `peakHours`, `publicHolidaySpans` with localized names, `cumulative`, `today`, and `pricingKnown`. It does not expose internal `todayStamp` or calendar-source metadata. The client still receives `today` as a change signal, but displays the open Session's client-time-zone day from authenticated RPC alongside the all-session total. `balanceEnabled` is presentation/configuration metadata. Its introduction during 0.8.x did not change that release's persisted ledger state version `7`; this historical observation does not describe the current projection version or later refold requirements.
- The DSH contract uses `wire.viewSchema` to provide projection data to the client. Without `wire`, `useProjection("billingLedger")` receives no renderable data.
- If the projection state or wire view changes, update the state schema, wire view schema, client consumer, and `stateVersion` together.
- `todayStamp` clears last-day cost before folding events from another calendar day, preventing values from different days from being mixed.

### Pricing

- Current price sources: [CNY price table](https://api-docs.deepseek.com/zh-cn/quick_start/pricing/) and [USD price table](https://api-docs.deepseek.com/quick_start/pricing/). Historical prices should use dated pricing-page snapshots and independent news articles that state prices. The [Chinese updates](https://api-docs.deepseek.com/zh-cn/updates) and [English updates](https://api-docs.deepseek.com/updates/) are mainly for confirming model release order; do not use them as the sole price source unless they explicitly state a price.
- `PRICE_HISTORY` is the billing source of truth, with effective periods ordered oldest to newest per model. `PRICES` is the latest-price compatibility view for calls without a timestamp and for configuration merging.
- `PRICE_NOTICES` records pricing announcements and their status. `cancelled` and `effective-no-rate-change` notices do not create billing periods.
- Each pricing-related news entry has paired `zhCN` and `en` sources. The complete discovery index is `docs/DEEPSEEK_NEWS_INDEX.md`, based on the official documentation sidebar rather than guessed URLs. The index notes whether an article states prices, an effective time, or that prices remain unchanged.
- The official exact Beijing effective times are 2026-08-17 00:00 and 2026-09-10 12:00. April 2026 changes supported only by date-level evidence use `effectivePrecision: "date"` and Beijing midnight as a deterministic boundary.
- A price override applies to the specified model's entire history, suitable for private proxies or custom contracts. Other built-in models continue to use official historical periods.
- Percentages, abbreviated token counts, and amounts are truncated, never rounded.
- Beijing time uses a fixed UTC+8 offset independent of the Host time zone or daylight-saving time. Saturdays and Sundays always use off-peak pricing, including weekend makeup workdays. Statutory holidays in bundled annual calendars also use off-peak pricing all day. Unsupported years retain weekend rules and the configured weekday `peakHours` fallback.
- `cacheReadTokens` use the cache-hit price, uncached input uses the cache-miss price, and output uses the output price. Cache writes use an optional, explicit per-model `cacheWrite` price. If a message reports positive cache-write usage without an applicable price, that cost is unknown; a missing or zero cache-write count needs no cache-write price.
- A model must have complete peak/off-peak and CNY/USD cache-hit, cache-miss, and output prices for each enabled currency to be priced. `cacheWrite` is optional unless usage reports a positive cache-write count.
- Unknown models and incomplete prices return `null`; the projection sets `pricingKnown` to `false` and does not fall back to another model's price.
- Vision pricing must remain equal to Flash pricing where the official table specifies that relationship. Add a built-in model only when all required prices have evidence.

### Annual statutory-holiday calendar

- Annual dates and source metadata live only in `lib/billing-calendar/<year>.js`. Host and client code obtain data through `lib/billing-calendar/index.js`; the Desktop client receives date spans and the Chinese and English names it needs to display.
- Each annual file preserves every date in the full holiday periods published by the State Council notice, including weekend dates. Weekend makeup workdays are not holiday data.
- The client labels a date in this order: statutory holiday, weekend, then weekday peak/off-peak. This label does not change the cost calculation rule.
- If the projection wire view changes, update its schema, client consumer, and `stateVersion`. If historical period classification changes, also increment the version so old totals are refolded.
- The bundled years are 2026 and 2027. Unsupported years do not infer future holidays and keep the existing weekday/weekend rules. Before adding a year, check the State Council General Office notice and follow `docs/BILLING_CALENDAR.md`.

### Credentials and balance

- Resolve and use the API key only on the Host through `credentials.resolve()` using the `apiKeyEnv` reference from the active official adapter's settings snapshot (default `DEEPSEEK_API_KEY`). DSH's credentials service owns storage and precedence. Balance does not fall back to a different reference or directly inspect process environment for the key.
- The API key must not enter the client bundle, projection, Session log, URL, or ordinary error output.
- The Host exposes balance through the exact `/api/usage-scope/getBalance` route. The client sends a Session ID and `AbortSignal`, never a trusted provider. It receives the resolved provider identity, balance numbers, and safe error markers.
- The Host calls DSH `sessionController.projections({ sessionId }, signal)` to read the current `modelSelection` without resuming or activating an Agent. It applies the pinned Session Controller precedence: `next` (pending selection), otherwise `lastUsed`, otherwise `agentDefaultModel.currentSelection()` when the Session has no model history. An invalid Session/projection/default or unsupported provider fails closed.
- `deepseek-account` uses only DSH `deepseekAccount.getBalance(AccountClientMetadata)` for the selected account balance. It sums the service's `value` recharge wallets and `bonusWallets` promotional wallets by currency. DSH returns `null` when there is no usable account session; API credentials are not read.
- `deepseek-official` reads `total_balance` from `/user/balance`, which includes the unexpired granted and topped-up amounts.
- `deepseek-official` is balance-eligible only when `llm.listProviders()`, `llm.listConfigurableProviders()`, and `settings.describe({ redactSecrets: true })` verify one active official route, its known settings namespace, and an empty settings path. The settings descriptor revision, canonicalized effective endpoint, exact `apiKeyEnv` reference, and Host route/settings generations form one in-memory route identity. Endpoint precedence matches pinned DSH: configured `baseURL`, then `launchEnvironment.get("DEEPSEEK_BASE_URL")`, then `https://api.deepseek.com/anthropic`. Only the canonical Messages root is accepted; custom HTTPS proxies, HTTP, lookalike hosts, non-default ports, and other paths fail before credential lookup. The exact route reference is resolved through `credentials.resolve()` and used only at `https://api.deepseek.com/user/balance` with `redirect: "error"`. The Fetch deadline is 20 seconds. `balance.apiBase` is retained as an ignored legacy configuration field and cannot alter the request destination. A legacy `balance.provider` field is also ignored.
- The Host rechecks route identity before credential lookup, immediately before Fetch, and after the response. Adapter topology and matching settings updates advance local generations; configuration identity also includes the Settings Forms revision. Official in-flight balance calls coalesce only within the same route identity. This establishes intended route association but cannot cryptographically establish API-key ownership; credentials are supplied by the administrator and DSH's credential provider.
- DSH's account balance service has an internal default deadline of 30 seconds and a configured maximum of 120 seconds. The plugin bounds its wait at 125 seconds; the total Host operation is capped at 160 seconds. The client RPC has a 165-second deadline. These limits allow the pinned account service's maximum plus projection/serialization headroom.
- DSH Connection RPC cancellation is passed to the Host and official Fetch. The account service API has no caller `AbortSignal`; client cancellation stops waiting and discards the response, while DSH's own bounded account deadline ends the underlying call. Concurrent requests for one provider share an in-flight provider call; results are not cached across Sessions.
- Client balance state is keyed by Session and generation. A Session/provider change clears the value and cancels the prior RPC; late responses are ignored. Each refresh clears the prior value before waiting, and a successful value expires after five minutes. A timed-out RPC settles the scheduler so the next scheduled refresh can proceed.
- The Host holds a per-Session selection lease through response publication. `sessionProjections.onChanged()` advances it when `modelSelection` changes; `session/created` and `session/disposed` cover Session lifecycle. The listener disposer is attached to the plugin's owning Cordis effect. The `/api` handler performs a synchronous final selection/default/route check after the RPC await and immediately before JSON serialization. An A→B→A change advances the lease twice, so provider-string equality cannot revive the original operation. A default-only Session is re-resolved from `agentDefaultModel.currentSelection()` on every request and is invalidated by settings updates. These use the pinned [Session projection change feed](https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/1600d8a1e140dcde43a1a0941940a0480712c011/packages/session/session-projection/src/index.ts), [model-selection projection](https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/1600d8a1e140dcde43a1a0941940a0480712c011/packages/api/session-controller/src/model-selection-projection.ts), and [Session Controller projection read](https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/1600d8a1e140dcde43a1a0941940a0480712c011/packages/api/session-controller/src/index.ts).
- Official route and credential changes advance Host-local, nonsecret generations. Every delivered `credentials/reference-updated` event synchronously advances the credential and balance generations and aborts all official balance work before any optional route inspection; the Host listener itself does not resolve the event's reference or dispatch a request. This conservative invalidation can refresh unrelated official balance views, but their requests still use only the currently selected route's configured reference. The Host captures the route/credential generation before resolving the configured key, rechecks route and Session authorization after each asynchronous boundary, immediately before Fetch, after Fetch, and at response publication. The official result includes the Host balance generation; the client also clears and aborts official entries on forwarded settings, adapter, and credential notifications, on Connection reset, and on Session removal. These generation values identify observed configuration change only: they do not identify a secret, prove its owner, or derive from it. The pinned [Remote event allowlist](https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/1600d8a1e140dcde43a1a0941940a0480712c011/packages/api/remotes/src/remote-events.ts) carries the client invalidation notifications.
- The pinned credentials event fires synchronously after a provider-managed reference change commits, and listener failures are contained. It does not report ambient process-environment changes. DSH provides no credential version or transaction that atomically couples `credentials.resolve()` to outbound Fetch. If a managed mutation races after resolution and before its update event is observed, one already-resolved key can still be dispatched to the fixed official balance URL; a later event prevents its result from being published, but cannot retract bytes already sent. An unannounced ambient environment change has no immediate invalidation signal; the existing five-minute successful-value age bound is the fallback. See the pinned [credential service](https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/1600d8a1e140dcde43a1a0941940a0480712c011/packages/credentials/credentials/src/index.ts) and [credential event contract](https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/1600d8a1e140dcde43a1a0941940a0480712c011/docs/subsystems/credentials.md).
- Official balance response bodies are decoded incrementally and capped at 64 KiB of actual received bytes, regardless of `Content-Length`. Oversized, invalid UTF-8/JSON, or malformed balance payloads return sanitized unavailable results; the same 20-second Fetch deadline and abort signal remain in force.
- The daily-cost RPC remains profile-wide by design. Pinned Connection admits each shared `/api` request as the authenticated profile operator; it does not define a per-Session principal. The Host reads the profile's SessionQuery corpus and returns the requesting Session's daily slice plus all-Session totals. The client-supplied Session ID selects that slice, not an independent authorization identity. This retains DSH's existing operator/profile boundary and aggregate feature; the pinned [Connection security contract](https://raw.githubusercontent.com/deepseek-ai/deepseek-harness/1600d8a1e140dcde43a1a0941940a0480712c011/packages/client/connection/README.md) documents that every admitted request speaks for one operator Peer.
- Active provider metadata, configurable-provider declarations, and settings namespaces are separate Host APIs; the pinned surface does not cryptographically attest they came from the same adapter instance. The plugin retains uniqueness, namespace, settings-path, endpoint, and credential-reference checks and fails closed for unknown/ambiguous declarations. This assumes the pinned stock DSH composition and trusted Host plugins. A malicious privileged Host plugin could spoof those APIs and is outside this plugin's trust boundary; no proof is manufactured from public metadata.
- `balanceEnabled` in the billing wire view prevents the client from registering the balance refresh task when disabled. Cost projection and Local Today aggregation remain independent. Provider, credential, authentication, HTTP, deadline, and network failures return empty balances with stable sanitized error codes; they never select another provider or terminate the DSH application.

## Known limitations

- Local Today still checks the profile's complete Session corpus. A cold read may validate and fold every stored log; an unchanged source reuses its detached fold, and an append to the same live Session reads only the new range. Supported Tree discovery reuses DSH's parent-owned catalog projections on validated cuts and otherwise calls DSH's authoritative discovery. Cold Local Today can exceed five seconds on large profiles. The earlier serial PERF01 measurements and two-second usage debounce describe the historical implementation. In the 0.9.0 qualification corpus, observed cold completion improved from roughly 52 seconds to roughly 15 seconds after the public `observeSession` path replaced per-Session persistence-listing preflights. Warm requests use the date/time-zone cache. The separate 0.10.3 measurements are recorded under [isolated performance measurements](#isolated-performance-measurements).
- Live nested Subagent creation and newly created fork sessions were not directly exercised during final qualification. Nested membership, fork inheritance, and their no-double-count behavior retain real-corpus and deterministic coverage.
- The one-column detail popup fallback is deterministic-only because DSH's practical minimum window width did not reach that inner container condition. Compact 2×2 and compact 1×4 were both runtime-observed.
- Exact Provider D reconciliation uses the frozen provider snapshot; the local ledger residual is the provider-backed session-title auxiliary request, which is outside accepted Session usage events. Do not describe C and D as numerically identical at the plugin ledger level.
- Session and Local Today use the current Desktop renderer IANA calendar day. Session covers only the open Session; Local Today covers all Sessions in the current DSH profile. They read live and persisted logs through `sessionQuery`; unreadable history or a missing query service makes the affected scope unavailable. Local Today includes subagent Sessions and excludes fork-inherited events. Both are local-log estimates rather than official account bills. Peak/off-peak pricing and the period label remain based on Beijing time.
- Costs are local estimates; the final amount is determined by DeepSeek's official bill.
- Balance follows the current Session's effective provider. The account route requires the selected account service to be authenticated and sums the recharge and promotional wallets returned by that service; the official route reports `total_balance`, including unexpired grants, and requires the active adapter's verified canonical Messages endpoint, its configured `apiKeyEnv` credential reference, and the `/user/balance` response format. If `baseURL` is unset and DSH does not expose its launch-environment snapshot, the Host fails closed rather than inspect process environment directly. A selected source failure is returned directly with no fallback. Account-service calls cannot be canceled by the client because the pinned DSH method accepts no signal, but DSH bounds them at 120 seconds maximum.
- A Desktop local-directory installation links the repository but does not install its dependencies. Before using this development path, run `npm install --omit=dev --no-package-lock --ignore-scripts` from the repository root. A Desktop GitHub installation uses the profile's pnpm to install declared dependencies and requires a Desktop restart. After installation, check that the Desktop profile's `cordis.patch.yml` enables costs and currencies; they are off by default.

## Build and validation

Before submitting, run:

~~~powershell
node --check lib/index.js
node --check lib/client.js
node --check lib/usage.js
node --check lib/session-usage.js
node --check lib/parallel-read.js
node --check lib/session-worker.js
node --check lib/local-cache.js
node --check lib/pricing.js
npm test
npm run check:language
git diff --check
~~~

For pricing changes, also verify:

- Beijing weekday peak and off-peak labels.
- Regular and makeup weekends are off-peak.
- Bundled statutory holidays take precedence in labels; unsupported years keep the weekday/weekend fallback.
- The three Flash IDs have identical built-in prices.
- `costOf()` returns `null` for unknown models.
- A complete model added with `overridePricing` is priced.
- Cache-write usage is ignored when absent or zero, priced only from an explicit applicable `cacheWrite` rate, and unknown when positive usage has no rate.
- Custom CNY/USD prices, independent balance failures, and unknown-pricing display still meet their contracts.

For an installation check, install through DSH Desktop's Add Plugin flow, enable cost and currency settings in `$DSH_HOME/profiles/desktop/cordis.patch.yml`, and restart Desktop. Check native StatsPills, the compact Session/Subagents/Local Today/Balance footer, detail token rows, unavailable/unknown states, balance display, date type, pricing period, and the 2×2/1×4 responsive layout.

A Desktop manual check must use the Desktop app's plugin manager and the separate `desktop` profile. Verify native StatsPills, the compact footer, Local Today, subtree and no-descendant cases, and balance display with both API-key and account-login authentication. The one-column detail popup is deterministic-only at DSH's practical minimum window width.

## Release checks

1. Run `npm run check:upstream`. Review any detected News, dated update, token-price, Search/Fetch price, server-side billing policy/effective-time, or navigation changes against their official source pages before updating the baseline.
2. Choose the release version and date:
   - Update the version in `package.json`.
   - Add the matching release section to `CHANGELOG.md`.
   - Update `README.md` only when installation, configuration, compatibility, or current usage changes.
   - Update this guide when architecture, limitations, key decisions, or maintenance steps change.
   - Update `AGENTS.md` only when repository maintenance requirements change.
3. Verify the `engines.dsh` minimum-version matrix using the pinned compatibility predicate (`semver.satisfies(runtimeVersion, range, { includePrerelease: true })`): reject `0.2.0-rc.2` and `0.2.1-rc.0`; admit `0.2.1-rc.1`, `0.2.1-rc.2`, later RCs, stable `0.2.1`, and later versions. DSH `v0.2.2-rc.1` is the runtime actually qualified for 0.9.0. Also verify the DSH projection, slot, locale, and RPC contracts before claiming a runtime qualification.
4. Run the existing Node test suite, syntax checks, pricing regression checks, the language-policy check, and `git diff --check`.
5. Synchronize `README.zh.md` with the canonical README for the release. Confirm its version matches `package.json` and record the synchronization in `docs/localization-manifest.json`. A release is incomplete until this check passes.
6. Reinstall into a test profile and check native StatsPills, the separate billing row, pricing-period status, unknown models, and both DSH account states with and without an API key present.
7. Check Git for credentials, local configuration, caches, and temporary artifacts before creating the single local candidate commit. Do not create a Git tag or GitHub Release while DSH stable is unavailable.

### Publication policy

Maintain one active main branch. The engine range expresses the minimum Host contract, while the qualification record separately states the latest observed working runtime and each tested scope. A new DSH RC does not by itself require a new plugin release. Keep bounded release work in one local, amendable candidate commit. Do not create Git tags or GitHub Releases. After Architecture approval, the user performs any manual remote push.

### Upstream documentation check

~~~powershell
npm run check:upstream
node scripts/check-deepseek-docs.mjs --snapshot
~~~

For a clean source checkout, install the runtime and checker development dependencies before running these commands:

~~~powershell
npm install --no-package-lock --ignore-scripts
~~~

`marked` and `parse5` are development-only. A runtime-only source install can use `npm install --omit=dev --no-package-lock --ignore-scripts`; that path excludes both checker parsers. Desktop Git installations resolve the plugin's declared runtime dependencies from the profile package manager.

The default command reads `docs/deepseek-docs-baseline.json` and compares normalized official facts. It discovers News from the English home page and combines the API documentation sidebar from the English Models & Pricing page with the separate News sidebar from the newest article. It also extracts dated entries from the English `/updates/` page and Flash and Pro model-version/token-price rows from the English and Chinese human-readable pricing pages. For Search/Fetch, the two linked Markdown editions are the sole fee and server-side policy inputs: [English pricing Markdown](https://api-docs.deepseek.com/quick_start/pricing.md) and [Chinese pricing Markdown](https://api-docs.deepseek.com/zh-cn/quick_start/pricing.md). The HTML pages continue to supply token prices and navigation, not Search/Fetch fees.

The checker uses Marked's GFM lexer/renderer and parse5's HTML fragment tree for chapter identity only. It reads actual `id` attributes and parsed heading text, including supported Markdown emphasis, links, code, comments and character references, then binds the unique standalone anchors and level-two headings to top-level GFM source tokens. A protected heading link follows one rendered rule whether written as a GFM link or ordinary HTML `<a>`: it must have a nonblank `href` resolving to HTTP or HTTPS against that locale's public pricing Markdown URL, and may have only an optional `title` attribute. Links are not followed. In the whole rendered document, each anchor must remain an empty `<a>` with only its expected ID inside an attribute-free top-level paragraph, and each protected heading must remain a supported top-level heading directly after its anchor. The significant top-level siblings from the Search/Fetch anchor through the OCR witness table must serialize identically to that same interval rendered from native GFM tokens. This rejects markup wrappers or other source structure that moves or hides pricing evidence. Hidden/style/event and unknown attributes, active URL schemes, controls, and ambiguous heading markup fail closed. Code examples, template contents, `data-id` attributes and ordinary fragment links do not declare the protected anchors. Only the protected Search/Fetch and OCR titles must be unique; unrelated headings and later product contents remain independent. Fees, units, policy wording and dates continue to be read from native GFM tokens. Each raw Search/Fetch table row must have exactly three pipe-delimited cells before Marked's parsed rows are used. The OCR boundary also requires its known document-parsing and OCR guide links and per-1,000-page unit in one coherent row. Its amount must have a valid currency shape, but the amount is not recorded or compared. Competing protected headings or markers, unsupported rendered context, generic fee tables, unknown paragraphs, malformed amounts or units, and unsuitable HTTP status or content type fail closed with exit 1. A well-formed additional successful-request category returns exit 2 for review, even if copied into a candidate baseline. This is a narrow static Markdown source contract, not a browser renderer or a general-purpose Markdown validator.

Unknown request-charge categories with parseable facts always produce exit 2, including after their labels appear in a local baseline. Unknown source text, malformed charge rows, unknown token-price metrics, duplicate metric/band rows (even with matching values), incomplete tuples, ambiguous tables or policy statements, and invalid dates fail with exit 1. It exits 0 only when supported facts match, 2 when a semantic change or baseline migration is detected, and 1 for network, parsing, or required-field failures. The published schema-v2 baseline requires explicit migration to schema v3.

The --snapshot option prints a structured candidate containing source URLs and current normalized facts; it never writes the approved baseline. `--baseline <path>` can compare against an explicit JSON baseline for offline checks. Review each new or changed fact and its official source before explicitly updating deepseek-docs-baseline.json. The comparison ignores checkedAt, so a new scan timestamp is not reported as an upstream change. Unrecognized request-charge categories are reported as upstream changes for review and are not added to the plugin ledger. The checker does not update PRICE_HISTORY, billing logic, or the projection.

On 2026-09-29, the upstream site separated API Guides, News, and other resources into distinct API documentation and News sidebars. The old guide, pricing, and 18 historical-news links remained accessible, and the News paths and titles were unchanged. The sidebar baseline was therefore rebuilt for the new navigation only; prices and historical announcements were not changed.

The 2026-10-17 baseline refresh adds the V4.1-Flash-1017 News entry and two dated `/updates/` entries. Official pricing sources show that the Flash API ID and token rates are unchanged, while Search and Fetch have separate successful-request fees and a server-side tool-call billing start at 2026-11-01 00:00 Beijing time. The published schema-v2 baseline stores that typed start timestamp and its English/Chinese HTML pricing-page URLs. Search/Fetch fees are not folded into the Session token ledger.

The schema-v3 baseline retains the same model token prices and direct Search/Fetch API rates. Its `serverSideTools` record stores direction `per-tool-charge-ends` and the effective timestamp `2026-11-18T12:00:00+08:00`. The original November 1 start remains in the dated history above and the exact published v2 baseline fixture. The v3 Search/Fetch source records point to the two Markdown URLs above; token-pricing source records continue to point to the human-readable HTML pages. The refresh also records the November 13 News/update and the official navigation paths with trailing slashes.

## Maintenance workflow

1. Before changing the repository, read `README.md`, this guide, `CHANGELOG.md`, and `AGENTS.md`.
2. When DSH changes, verify the corresponding source contract before changing compatibility statements or projection integration.
3. Put user-visible changes in `CHANGELOG.md`; update this guide for architecture, limitations, and key decisions.
4. Expand `README.md` only for installation, configuration, or current-use changes.
5. Put temporary review, diagnostics, download, patch, and validation scripts, sample data, logs, and other helper artifacts under `.work/`. Maintained project scripts belong in `scripts/`.

## Language policy

English is the canonical language for engineering and maintenance: identifiers, comments, developer documentation, maintenance instructions, and non-localized diagnostics. The application may retain target-language locale dictionaries and localized labels. Preserve original-language names and wording in statutory data, official documents, legal references, citations, and authentic source material where appropriate. Localized test fixtures, expected values, and multilingual examples are valid and remain testable.

Do not impose a blanket prohibition on CJK characters in source. The language check covers canonical Markdown prose, maintenance scripts, and code/config comments while excluding documented locale resources, source data, tests, examples, and the Chinese README snapshot. Detailed engineering documents do not need translated copies.

English documentation is canonical. `README.zh.md` is a release-scoped comprehension snapshot of the user-facing README, not a second continuously maintained source. The localization manifest records the mapping, snapshot version, and synchronization rules; every release must check and synchronize the snapshot.

## Repository Git identity and local work area

This repository uses the project-specific Safe Public Git identity `dsh-usage-scope <dsh-usage-scope@example.invalid>`. Do not change global Git identity. `.work/` is ignored local working space; do not track files there. Apply pinned SEG evidence-retention requirements before disposing of evidence in it; ignore status and age do not authorize disposal. `.githooks/` stores the maintained repository safety tools. Enable the identity check hook locally with:

~~~sh
git config --local core.hooksPath .githooks
~~~

For a fresh clone, use repository-local settings only:

~~~sh
git config --local user.name "dsh-usage-scope"
git config --local user.email "dsh-usage-scope@example.invalid"
git config --local core.hooksPath .githooks
~~~

Before a candidate commit, read back the effective author and committer with `git var GIT_AUTHOR_IDENT` and `git var GIT_COMMITTER_IDENT`; inspect signing and text settings with:

~~~sh
git config --show-origin --show-scope --get-all core.hooksPath
git config --show-origin --show-scope --get-all core.autocrlf
git config --show-origin --show-scope --get-all core.safecrlf
git config --show-origin --show-scope --get-all commit.gpgsign
git config --show-origin --show-scope --get-all gpg.format
git config --show-origin --show-scope --get-all user.signingkey
git check-attr text eol -- README.md README.zh.md DEVELOPMENT.md AGENTS.md .gitignore .githooks/pre-commit
~~~

`.gitattributes` governs tracked text as LF and Windows `.bat`/`.cmd` files as CRLF.

If `commit.gpgsign` has no effective configured value and no intentional signing policy needs preservation, use this repository's unsigned-history setting:

~~~sh
git config --local commit.gpgsign false
~~~

If any value is present, preserve it and do not run that command.
