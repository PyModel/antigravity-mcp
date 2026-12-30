# Changelog

## [2.16.0](https://github.com/PyModel/antigravity-mcp/compare/v2.15.3...v2.16.0) (2026-12-30)

### Features

* add opt-in project tools and model consultations to MCP and Pi ([#217](https://github.com/PyModel/antigravity-mcp/pull/217))
* configure Pi MCP hosts and track background runs by ID ([#215](https://github.com/PyModel/antigravity-mcp/pull/215))

## [2.15.3](https://github.com/PyModel/antigravity-mcp/compare/v2.15.2...v2.15.3) (2026-12-27)

### Bug Fixes

* resolve streaming usage, daemon lifecycle, and Pi ACP issues ([#212](https://github.com/PyModel/antigravity-mcp/pull/212))

## [2.15.2](https://github.com/PyModel/antigravity-mcp/compare/v2.15.1...v2.15.2) (2026-12-26)

### Bug Fixes

* keep the answer and the error in structured replies ([#211](https://github.com/PyModel/antigravity-mcp/pull/211))

### Documentation

* remove the refused clean-up step from the verify skill ([#208](https://github.com/PyModel/antigravity-mcp/pull/208))
* stop the verify skill when its work folder is not set ([#210](https://github.com/PyModel/antigravity-mcp/pull/210))

## [2.15.1](https://github.com/PyModel/antigravity-mcp/compare/v2.15.0...v2.15.1) (2026-12-26)

### Bug Fixes

* sign in to Antigravity from Pi without replacing the agy login ([#206](https://github.com/PyModel/antigravity-mcp/pull/206))

## [2.15.0](https://github.com/PyModel/antigravity-mcp/compare/v2.14.2...v2.15.0) (2026-12-26)

### Features

* support Pi CLI and Roam with isolated Antigravity turns ([#202](https://github.com/PyModel/antigravity-mcp/pull/202))

### Bug Fixes

* close gaps in git hook tracking, steering interrupts and daemon hand-over ([#203](https://github.com/PyModel/antigravity-mcp/pull/203))

### Documentation

* show how to install in Pi CLI and Pi Roam ([#205](https://github.com/PyModel/antigravity-mcp/pull/205))

### CI & Automation

* bump the actions-version-updates group with 2 updates ([#198](https://github.com/PyModel/antigravity-mcp/pull/198))

## [2.14.2](https://github.com/PyModel/antigravity-mcp/compare/v2.14.1...v2.14.2) (2026-12-25)

### Bug Fixes

* **confine:** keep asking a slow macOS log for write denials ([#201](https://github.com/PyModel/antigravity-mcp/pull/201))
* **runner:** classify agy print_timeout as timed_out, not network ([#200](https://github.com/PyModel/antigravity-mcp/pull/200))

### CI & Automation

* run every pre-PR check from one script ([#195](https://github.com/PyModel/antigravity-mcp/pull/195))

### Thanks

Thanks to @ilyasallkan for reporting issues.

## [2.14.1](https://github.com/PyModel/antigravity-mcp/compare/v2.14.0...v2.14.1) (2026-12-23)

### Bug Fixes

* close five rare gaps in change reports and backup cleanup ([#189](https://github.com/PyModel/antigravity-mcp/pull/189))
* **tools:** correct what the token budget text says ([#193](https://github.com/PyModel/antigravity-mcp/pull/193))
* **tools:** say that max_tokens counts input tokens too ([#192](https://github.com/PyModel/antigravity-mcp/pull/192))

## [2.14.0](https://github.com/PyModel/antigravity-mcp/compare/v2.13.0...v2.14.0) (2026-12-22)

### Bug Fixes

* **daemon:** keep bulk run actions inside the calling session ([#176](https://github.com/PyModel/antigravity-mcp/pull/176))
* **daemon:** start agy with the environment of the session that asked ([#180](https://github.com/PyModel/antigravity-mcp/pull/180))
* do not repeat a finished write or lose an interrupted run ([#177](https://github.com/PyModel/antigravity-mcp/pull/177))
* keep the server alive when a workspace root is a file ([#187](https://github.com/PyModel/antigravity-mcp/pull/187))
* refuse every second copy of a write, and report cut-off scans right ([#186](https://github.com/PyModel/antigravity-mcp/pull/186))
* **runner:** stop ending healthy runs as not signed in ([#175](https://github.com/PyModel/antigravity-mcp/pull/175))
* **tracking:** report and refuse changes to git hooks and configuration ([#181](https://github.com/PyModel/antigravity-mcp/pull/181))

### CI & Automation

* bump setup-node to 7.2.0 and release-please-action to 5.0.3 ([#150](https://github.com/PyModel/antigravity-mcp/pull/150))
* **release:** shorten the release notes and size a release by its fixes ([#183](https://github.com/PyModel/antigravity-mcp/pull/183))
* wait out longer macOS runner shortages before a run stays red ([#182](https://github.com/PyModel/antigravity-mcp/pull/182))

### Thanks

Thanks to @nixlcode for reporting issues.

## [2.13.0](https://github.com/PyModel/antigravity-mcp/compare/v2.12.0...v2.13.0) (2026-12-16)


### Features

* resolve ledger issues AG-11, AG-21, AG-22, and AG-25 ([#164](https://github.com/PyModel/antigravity-mcp/issues/164)) ([d4f8b85](https://github.com/PyModel/antigravity-mcp/commit/d4f8b855b9a2988fa275266fcbb52d591348d213)) by @elkaix


### Bug Fixes

* **ci:** eliminate macOS Vitest timeout flakes in concurrency proofs and subprocess tests ([#166](https://github.com/PyModel/antigravity-mcp/issues/166)) ([6b708c4](https://github.com/PyModel/antigravity-mcp/commit/6b708c4efb99c568dfa167571bc2ab76989c09c5)) by @elkaix
* **plugin:** keep plugin-runtime byte-exact across Git EOL filters ([#163](https://github.com/PyModel/antigravity-mcp/issues/163)) ([b4a6a62](https://github.com/PyModel/antigravity-mcp/commit/b4a6a62b0e37de80d17aea7366dea3f0e7277aff)) by @elkaix

### Contributors

Thanks to @elkaix for contributing to this release!
Special thanks to @H15teve for reporting issues addressed in this release.

## [2.12.0](https://github.com/PyModel/antigravity-mcp/compare/v2.11.0...v2.12.0) (2026-12-14)


### Features

* **mod:** show each run's model and effort in the monitor ([#154](https://github.com/PyModel/antigravity-mcp/issues/154)) ([f7a87c4](https://github.com/PyModel/antigravity-mcp/commit/f7a87c43efdf62634e749e02852e752312ae4172)) by @elkaix


### Bug Fixes

* **ci:** lint the current commit list when the PR event count is stale ([#157](https://github.com/PyModel/antigravity-mcp/issues/157)) ([9387fab](https://github.com/PyModel/antigravity-mcp/commit/9387fab79f39b0bc110b78740e635964504e472d)) by @elkaix
* **ci:** survive macOS runner shortages without weakening the gate ([#159](https://github.com/PyModel/antigravity-mcp/issues/159)) ([b2fb89a](https://github.com/PyModel/antigravity-mcp/commit/b2fb89a5acbfcd79965daf0b5379c235847553c4)) by @elkaix
* **login:** stop reporting signed out when evidence conflicts ([#148](https://github.com/PyModel/antigravity-mcp/issues/148)) ([#156](https://github.com/PyModel/antigravity-mcp/issues/156)) ([8ab82de](https://github.com/PyModel/antigravity-mcp/commit/8ab82dec55c4e7f2885cf068ae3c8bc501f84567)) by @elkaix
* **mod:** keep transcript rows static so AGY runs stop repainting the screen ([#153](https://github.com/PyModel/antigravity-mcp/issues/153)) ([d2db2c8](https://github.com/PyModel/antigravity-mcp/commit/d2db2c88ae0dfe31addfe01bf7994ac8fb7418cc)) by @elkaix
* **mod:** speak a failover without a requested model in words ([#160](https://github.com/PyModel/antigravity-mcp/issues/160)) ([15bf25b](https://github.com/PyModel/antigravity-mcp/commit/15bf25bee2b428e06e67bae4fc76e0540a797e17)) by @elkaix


### Performance Improvements

* **bridge:** coalesce probes and stop breaker, store and log-tail waste ([#155](https://github.com/PyModel/antigravity-mcp/issues/155)) ([e228029](https://github.com/PyModel/antigravity-mcp/commit/e2280292e9f3e71ccce611aea2d6d87459388546)) by @elkaix

### Contributors

Thanks to @elkaix for contributing to this release!

## [2.11.0](https://github.com/PyModel/antigravity-mcp/compare/v2.10.1...v2.11.0) (2026-12-12)


### Features

* **plugin:** ship a prebuilt, sha256-checked runtime on stable ([#151](https://github.com/PyModel/antigravity-mcp/issues/151)) ([1e48caa](https://github.com/PyModel/antigravity-mcp/commit/1e48caadd76e207726b392e62c378321bb19b75f)) by @elkaix

### Contributors

Thanks to @elkaix for contributing to this release!

## [2.10.1](https://github.com/PyModel/antigravity-mcp/compare/v2.10.0...v2.10.1) (2026-12-12)


### Bug Fixes

* **launcher:** run a pinned managed runtime instead of npx ([#147](https://github.com/PyModel/antigravity-mcp/issues/147)) ([05bcaed](https://github.com/PyModel/antigravity-mcp/commit/05bcaed26e925e6d13944a1d549907bb30aad2ba)) by @elkaix

### Contributors

Thanks to @elkaix for contributing to this release!

## [2.10.0](https://github.com/PyModel/antigravity-mcp/compare/v2.9.0...v2.10.0) (2026-12-12)


### Features

* **mod:** spinner and shimmer on running work, clearer activity, "use agy" routing ([#142](https://github.com/PyModel/antigravity-mcp/issues/142)) ([6c8bd61](https://github.com/PyModel/antigravity-mcp/commit/6c8bd6188360314397b6a848ce1b432b40894242)) by @elkaix


### Bug Fixes

* **confine:** stream Seatbelt denials live during confined runs ([#143](https://github.com/PyModel/antigravity-mcp/issues/143)) ([c5eb502](https://github.com/PyModel/antigravity-mcp/commit/c5eb50221ea56b31af1b6efaf49e9c8b39daae39)) by @elkaix
* guard retries and show recovery state in the Claude monitor ([#145](https://github.com/PyModel/antigravity-mcp/issues/145)) ([9a4a742](https://github.com/PyModel/antigravity-mcp/commit/9a4a742d660dfd37af5605ad6d0aa766929b9668)) by @elkaix
* stop progress for answered requests and move the plugin MCP config ([#141](https://github.com/PyModel/antigravity-mcp/issues/141)) ([dfb43ae](https://github.com/PyModel/antigravity-mcp/commit/dfb43ae53b21264088a2b913598f5aa006da840b)) by @elkaix


### Documentation

* **readme:** stop caching the stars badge for 30 days ([#139](https://github.com/PyModel/antigravity-mcp/issues/139)) ([0dbf533](https://github.com/PyModel/antigravity-mcp/commit/0dbf533972a522540318ede20076ed8b14f924f4)) by @elkaix

### Contributors

Thanks to @elkaix for contributing to this release!

## [2.9.0](https://github.com/PyModel/antigravity-mcp/compare/v2.8.0...v2.9.0) (2026-12-10)


### Features

* **mod:** redesign the AGY pane as AGY Monitor ([#134](https://github.com/PyModel/antigravity-mcp/issues/134)) ([99d3283](https://github.com/PyModel/antigravity-mcp/commit/99d3283a31f0687abf96dd1c71e5d10b3b3d8ac7)) by @elkaix


### Bug Fixes

* **bridge:** harden confinement, pre-admission gates, steering, and telemetry ([#131](https://github.com/PyModel/antigravity-mcp/issues/131)) ([38d3260](https://github.com/PyModel/antigravity-mcp/commit/38d326003837bf3aa0774aef15665ffb4ba3d232)) by @crimson-paw9
* **bridge:** own-bridge runway forecast and faster queued-steer folding ([#133](https://github.com/PyModel/antigravity-mcp/issues/133)) ([d4d7823](https://github.com/PyModel/antigravity-mcp/commit/d4d7823705e0ebb80a011abc05d9ce38fe551883)) by @crimson-paw9

### Contributors

Thanks to @crimson-paw9 and @elkaix for contributing to this release!

## [2.8.0](https://github.com/PyModel/antigravity-mcp/compare/v2.7.1...v2.8.0) (2026-12-10)


### Features

* **bridge:** resolve field-audit ledger findings (AG-15 through AG-26) ([#129](https://github.com/PyModel/antigravity-mcp/issues/129)) ([e64b565](https://github.com/PyModel/antigravity-mcp/commit/e64b565998eeb9f9e82512318d3c967acafe17c1)) by @crimson-paw9

### Contributors

Thanks to @crimson-paw9 for contributing to this release!
Special thanks to @elkaix for reviewing and merging PRs in this release.

## [2.7.1](https://github.com/PyModel/antigravity-mcp/compare/v2.7.0...v2.7.1) (2026-12-09)


### Bug Fixes

* **mod:** keep the stored selection on the Models tab ([#127](https://github.com/PyModel/antigravity-mcp/issues/127)) ([62a8ad8](https://github.com/PyModel/antigravity-mcp/commit/62a8ad8ec4fe1d6335d56899885afa8a08915073)) by @crimson-paw9

### Contributors

Thanks to @crimson-paw9 for contributing to this release!
Special thanks to @elkaix for reviewing and merging PRs in this release.

## [2.7.0](https://github.com/PyModel/antigravity-mcp/compare/v2.6.1...v2.7.0) (2026-12-09)


### Features

* **bridge:** add wait_any, file-backed I/O, and retro guardrails ([#124](https://github.com/PyModel/antigravity-mcp/issues/124)) ([b5808cf](https://github.com/PyModel/antigravity-mcp/commit/b5808cf15bc5eef8165787d2b3a58bf1a9e3f1ed)) by @crimson-paw9
* **mod:** add braille spinner and blue shimmer while active ([#126](https://github.com/PyModel/antigravity-mcp/issues/126)) ([0e48d45](https://github.com/PyModel/antigravity-mcp/commit/0e48d4509436da3234c6d42b6c35946ad9c6e63c)) by @crimson-paw9

### Contributors

Thanks to @crimson-paw9 for contributing to this release!
Special thanks to @elkaix for reviewing and merging PRs in this release.

## [2.6.1](https://github.com/PyModel/antigravity-mcp/compare/v2.6.0...v2.6.1) (2026-12-09)


### Bug Fixes

* **bridge:** resolve field-audit reliability, lock, and UX bugs ([#122](https://github.com/PyModel/antigravity-mcp/issues/122)) ([4f66c87](https://github.com/PyModel/antigravity-mcp/commit/4f66c87d4e79c05dfe496b287ceae17f41320598)) by @crimson-paw9

### Contributors

Thanks to @crimson-paw9 for contributing to this release!
Special thanks to @elkaix for reviewing and merging PRs in this release.

## [2.6.0](https://github.com/PyModel/antigravity-mcp/compare/v2.5.0...v2.6.0) (2026-12-09)


### Features

* **release:** add GitHub App token support, full credits, and PR thanks ([#119](https://github.com/PyModel/antigravity-mcp/issues/119)) ([6f25da1](https://github.com/PyModel/antigravity-mcp/commit/6f25da13a5befdf7c0c34761ac7ba9a544ac24cf)) by @crimson-paw9


### CI & Automation

* **release:** mint the bot token only when both credentials are set ([#121](https://github.com/PyModel/antigravity-mcp/issues/121)) ([24a4a71](https://github.com/PyModel/antigravity-mcp/commit/24a4a7132b63a54d88582b3003fb3c9fe6e0cb78)) by @elkaix

### Contributors

Thanks to @crimson-paw9 and @elkaix for contributing to this release!

## [2.5.0](https://github.com/PyModel/antigravity-mcp/compare/v2.4.1...v2.5.0) (2026-12-09)


### Features

* **ci:** prevent silent test hangs and credit release contributors ([#118](https://github.com/PyModel/antigravity-mcp/issues/118)) ([3db3966](https://github.com/PyModel/antigravity-mcp/commit/3db3966aba2d5e043b4c24f0b9e9ef838f867911)) by @crimson-paw9


### Bug Fixes

* harden bridge diagnostics, auth, run-store recovery, and monitor linking ([#115](https://github.com/PyModel/antigravity-mcp/issues/115)) ([c0d4f9a](https://github.com/PyModel/antigravity-mcp/commit/c0d4f9abd6a43cbea13f4fb77de85a20bc7406b1)) by @crimson-paw9

### Contributors

Thanks to @crimson-paw9 for contributing to this release!

## [2.4.1](https://github.com/PyModel/antigravity-mcp/compare/v2.4.0...v2.4.1) (2026-12-09)


### Bug Fixes

* follow up the [#106](https://github.com/PyModel/antigravity-mcp/issues/106) review findings and tie monitor calls to runs ([#112](https://github.com/PyModel/antigravity-mcp/issues/112)) ([290f35c](https://github.com/PyModel/antigravity-mcp/commit/290f35cc1c9483bac195aa58cfcef39fce5ad22c))

## [2.4.0](https://github.com/PyModel/antigravity-mcp/compare/v2.3.0...v2.4.0) (2026-12-09)


### Features

* **resilience:** hold runs through outages, stop agy 429 stalls ([#108](https://github.com/PyModel/antigravity-mcp/issues/108)) ([eee38cc](https://github.com/PyModel/antigravity-mcp/commit/eee38cc3d0466c114a42d46b6169c510ccc84606))
* steer queued and running delegations with steer_run ([#107](https://github.com/PyModel/antigravity-mcp/issues/107)) ([759542a](https://github.com/PyModel/antigravity-mcp/commit/759542a5e3c401c9287267f8eb19169bd9374201))


### Bug Fixes

* address every item of the [#102](https://github.com/PyModel/antigravity-mcp/issues/102) review ([#106](https://github.com/PyModel/antigravity-mcp/issues/106)) ([947901e](https://github.com/PyModel/antigravity-mcp/commit/947901e6870d7f27161b34a3f3dab6383d455a4c))
* agy session-reported issues, plus Zap speed and code pass ([#104](https://github.com/PyModel/antigravity-mcp/issues/104)) ([59a1ce4](https://github.com/PyModel/antigravity-mcp/commit/59a1ce419547a5912487083ce42d51eed2a3f31c))

## [2.3.0](https://github.com/PyModel/antigravity-mcp/compare/v2.2.1...v2.3.0) (2026-12-09)


### Features

* add experimental Windows support and process-tree teardown ([#72](https://github.com/PyModel/antigravity-mcp/issues/72)) ([3781a14](https://github.com/PyModel/antigravity-mcp/commit/3781a14727bdea0d6a2680b5c8b58bb51c82cb99))


### Bug Fixes

* review-swarm fixes for Windows support, write lock and monitor ([#102](https://github.com/PyModel/antigravity-mcp/issues/102)) ([e3b233f](https://github.com/PyModel/antigravity-mcp/commit/e3b233f2199630935c79ebb79fc87129e9fea768))

## [2.2.1](https://github.com/PyModel/antigravity-mcp/compare/v2.2.0...v2.2.1) (2026-12-08)


### Bug Fixes

* **test:** isolate fixture git runs from detached auto-maintenance ([#99](https://github.com/PyModel/antigravity-mcp/issues/99)) ([62004a5](https://github.com/PyModel/antigravity-mcp/commit/62004a5ab8c130079d72c8bfbbdea0c91bc96b43))

## [2.2.0](https://github.com/PyModel/antigravity-mcp/compare/v2.1.1...v2.2.0) (2026-12-08)


### Features

* **mod:** rebuild Claude Code AGY monitor with semantic color UI and docs ([#96](https://github.com/PyModel/antigravity-mcp/issues/96)) ([bbb49ba](https://github.com/PyModel/antigravity-mcp/commit/bbb49ba52c2e3f9fa3ed4546656012836db049ed))
* tell connected agents how to report a bridge fault ([#98](https://github.com/PyModel/antigravity-mcp/issues/98)) ([07f43eb](https://github.com/PyModel/antigravity-mcp/commit/07f43ebe3370e46cbee1dadd5fa4ddaf3a951d49))

## [2.1.1](https://github.com/PyModel/antigravity-mcp/compare/v2.1.0...v2.1.1) (2026-12-08)


### Bug Fixes

* explain empty agy responses instead of blaming the timeout ([#94](https://github.com/PyModel/antigravity-mcp/issues/94)) ([fea00ee](https://github.com/PyModel/antigravity-mcp/commit/fea00eef93f4462f9927af8abd603a72a57e5eec)), closes [#71](https://github.com/PyModel/antigravity-mcp/issues/71)
* **plugin:** serve Claude plugin from stable branch; fix release CI ([#92](https://github.com/PyModel/antigravity-mcp/issues/92)) ([cd2ac29](https://github.com/PyModel/antigravity-mcp/commit/cd2ac29565ce6f58ea7559cde988a5c7afb89151))

## [2.1.0](https://github.com/PyModel/antigravity-mcp/compare/v2.0.0...v2.1.0) (2026-12-08)


### Features

* add bundled Claude Code mod and live run telemetry ([#80](https://github.com/PyModel/antigravity-mcp/issues/80)) ([cefd747](https://github.com/PyModel/antigravity-mcp/commit/cefd7472e8c50075403b2671488eb5e5734f60c0))
* native Claude/Codex plugins, skills auto-link, and CI guards ([#78](https://github.com/PyModel/antigravity-mcp/issues/78)) ([c00b8e8](https://github.com/PyModel/antigravity-mcp/commit/c00b8e896f6d186626256f4e9b07e8a2bb2bd8d1))
* resilient delegation with balanced read-only defaults ([#79](https://github.com/PyModel/antigravity-mcp/issues/79)) ([07d1692](https://github.com/PyModel/antigravity-mcp/commit/07d169214ee4dadcc36b75e34193d76385790400))


### Bug Fixes

* **mcp:** resolve M1-M18 queueing, async runs, confinement & routing ([#86](https://github.com/PyModel/antigravity-mcp/issues/86)) ([32f4960](https://github.com/PyModel/antigravity-mcp/commit/32f49606be5d45a13fd9b9bef5c944bdab786d75))

## [2.0.0](https://github.com/PyModel/antigravity-mcp/compare/v1.1.0...v2.0.0) (2026-12-08)


### ⚠ BREAKING CHANGES

* adopt MCP 2026-07-28 (SDK v2) and verified npm auto-update ([#73](https://github.com/PyModel/antigravity-mcp/issues/73))

### Features

* adopt MCP 2026-07-28 (SDK v2) and verified npm auto-update ([#73](https://github.com/PyModel/antigravity-mcp/issues/73)) ([9f265ea](https://github.com/PyModel/antigravity-mcp/commit/9f265ea68193d353af4bf93c775dc8cd0feae22e))
* upgrade to MCP SDK v2, agy 1.5.26 alignment, and governance ([#74](https://github.com/PyModel/antigravity-mcp/issues/74)) ([80044e7](https://github.com/PyModel/antigravity-mcp/commit/80044e7b0723b11cac602f077386a0e82beea66f))


### Bug Fixes

* **ci:** eliminate macOS relay stdin EAGAIN and heartbeat test flakes ([#77](https://github.com/PyModel/antigravity-mcp/issues/77)) ([660c167](https://github.com/PyModel/antigravity-mcp/commit/660c167fff64cd1e9391c45f5f6b532aa0c55273))
* **ci:** wait for npm to serve a release before registering it ([#66](https://github.com/PyModel/antigravity-mcp/issues/66)) ([b04b4be](https://github.com/PyModel/antigravity-mcp/commit/b04b4be24e4bdad09dbb66f60f2145b7b39e153c))

## [1.1.0](https://github.com/PyModel/antigravity-mcp/compare/v1.0.0...v1.1.0) (2026-12-02)


### Features

* refuse a JSON schema whose root is not an object before dispatch ([df41d20](https://github.com/PyModel/antigravity-mcp/commit/df41d206b00ee6b26f05440ce7af3132c68f55ec))
* report an unknown follow_up session (agy 1.5.20+) as session_not_found ([df41d20](https://github.com/PyModel/antigravity-mcp/commit/df41d206b00ee6b26f05440ce7af3132c68f55ec))
* show the account quota from `agy usage` in agy_status ([df41d20](https://github.com/PyModel/antigravity-mcp/commit/df41d206b00ee6b26f05440ce7af3132c68f55ec))
* treat an empty organisation prepaid wallet (agy 1.5.17+) as a billing failure without failover ([df41d20](https://github.com/PyModel/antigravity-mcp/commit/df41d206b00ee6b26f05440ce7af3132c68f55ec))


### Bug Fixes

* **ci:** stop prettier failing on release-please output ([df41d20](https://github.com/PyModel/antigravity-mcp/commit/df41d206b00ee6b26f05440ce7af3132c68f55ec))

## [1.0.0](https://github.com/PyModel/antigravity-mcp/compare/v0.1.0...v1.0.0) (2026-11-22)


### ⚠ BREAKING CHANGES

* an unrecognised value for any AGY_* environment variable now stops the server instead of falling back to a default, and AGY_SKIP_PERMISSIONS / AGY_SANDBOX honour every documented boolean spelling rather than only "false" / "true". The conversation-cache fallback is gone: follow_up requires a session id the bridge itself returned. A run that asks for --mode plan or --sandbox on an agy build lacking the flag now fails instead of running unrestricted.
* the default model and built-in routing chains now target Gemini 3.7 Flash; setups pinned to agy listings without 3.7 models will fall back differently.

### Features

* add adversarial_review delegation tool ([67898c9](https://github.com/PyModel/antigravity-mcp/commit/67898c9c651d10ae2d5e3ca3338795d9538b7722))
* add AGY_ON_FAILURE strict mode ([12f25db](https://github.com/PyModel/antigravity-mcp/commit/12f25db504231d45558c4a54d403b26989456ba4))
* add analyze_files delegation tool ([816c2cc](https://github.com/PyModel/antigravity-mcp/commit/816c2ccbdf51d5f78f4c899e5d8b9cd64d774f1b))
* add config type for agy delegation ([d3eaabb](https://github.com/PyModel/antigravity-mcp/commit/d3eaabb8a5a41a9dec105531698c7e2e27783994))
* add deep_search delegation tool ([0d777f9](https://github.com/PyModel/antigravity-mcp/commit/0d777f97da352bfb3c76fb2c8834e6b02f3383d3))
* add follow_up session continuation tool ([a7ae51b](https://github.com/PyModel/antigravity-mcp/commit/a7ae51b15b933b7173ac6f75260410ac9939335a))
* add Gemini 4 routing and harden delegation ([#57](https://github.com/PyModel/antigravity-mcp/issues/57)) ([4529ab6](https://github.com/PyModel/antigravity-mcp/commit/4529ab614b09a51a75ee7f04b56907fdf82463b6))
* add quota duration parsing helpers ([6b58baa](https://github.com/PyModel/antigravity-mcp/commit/6b58baad68fbbf4be8871cecb91d2757a02e5fc8))
* add raw delegate tool ([b2af0a5](https://github.com/PyModel/antigravity-mcp/commit/b2af0a5e0fd170383f10ade5206fdf15cd03728e))
* add shared prompt rules and path resolution ([25c45d7](https://github.com/PyModel/antigravity-mcp/commit/25c45d7713a63d9d2ce2ca4035190b4fd2c0acf5))
* add stdio entry point ([79ce43f](https://github.com/PyModel/antigravity-mcp/commit/79ce43f347545f3f06471350cc2688a8d2f45f21))
* add tool response types ([7894761](https://github.com/PyModel/antigravity-mcp/commit/7894761d590fbdfb0db15223b26d3620d2245970))
* add typed quota exhaustion error ([1e7a895](https://github.com/PyModel/antigravity-mcp/commit/1e7a895da35f3d6a8567cbdd8fe2abfe542f56df))
* add web_lookup delegation tool ([8c17d8a](https://github.com/PyModel/antigravity-mcp/commit/8c17d8a056e6e0c5192da42b0e8130dfcaa41245))
* annotate results with model and session metadata ([e92971d](https://github.com/PyModel/antigravity-mcp/commit/e92971db8b4cd5466963de2878295c24f6583132))
* apply timeout precedence and conversation bypass ([07ee204](https://github.com/PyModel/antigravity-mcp/commit/07ee204f46c18141bb125711974c65831af1c5fc))
* ask the model once, lead with Gemini Flash High, fix effort for agy 1.2.1 ([#31](https://github.com/PyModel/antigravity-mcp/issues/31)) ([0ca41c5](https://github.com/PyModel/antigravity-mcp/commit/0ca41c582fe35c0778063be8edd112ab9399f456))
* build agy cli argument vector ([cfa6d81](https://github.com/PyModel/antigravity-mcp/commit/cfa6d814a2d976054e77a1b42d32984acb0a713a))
* cache the agy models listing ([e9342d9](https://github.com/PyModel/antigravity-mcp/commit/e9342d977ef089bbd6f7c7ecc5d9dfa0ca34da26))
* cancel runs on client abort ([367ae98](https://github.com/PyModel/antigravity-mcp/commit/367ae9840d051610171c06cac3fd06ed3d97b83d))
* capture session ids for follow-up ([94b9ab2](https://github.com/PyModel/antigravity-mcp/commit/94b9ab2ae8a6ff3c6c7f6f07f934176675475e32))
* close child stdin to avoid EOF hangs ([82683e1](https://github.com/PyModel/antigravity-mcp/commit/82683e1afe289388dc3fa86a7a2cfe966e0d53a0))
* create per-tool delegation handler ([e85aec6](https://github.com/PyModel/antigravity-mcp/commit/e85aec67c45d698603e15c99837c991854a9652c))
* dedupe concurrent listing fetches ([fbcaed9](https://github.com/PyModel/antigravity-mcp/commit/fbcaed905b67fc90d0c85c92f1ed63ce62ee88a1))
* default to Gemini 3.7 Flash (High) across all tool chains ([#17](https://github.com/PyModel/antigravity-mcp/issues/17)) ([a27c4cb](https://github.com/PyModel/antigravity-mcp/commit/a27c4cbcede6ae106f9f9b4afadd9d9252a8d1c8))
* detect quota exhaustion from the run log ([0180d96](https://github.com/PyModel/antigravity-mcp/commit/0180d967f92da7d2c502dbff2ec08e840b38b344))
* detect quota exhaustion in agy logs ([2c8a516](https://github.com/PyModel/antigravity-mcp/commit/2c8a51663559d88b9d4064824522f83a808dd4e4))
* enforce hard runtime deadline and kill policy ([33a320a](https://github.com/PyModel/antigravity-mcp/commit/33a320af93773a777336b0a21fca835b87a783b9))
* enforce read-only runs with the macOS sandbox ([#39](https://github.com/PyModel/antigravity-mcp/issues/39)) ([29f5b5c](https://github.com/PyModel/antigravity-mcp/commit/29f5b5c8d5f4343d1cab33c774f8deda359e64a2))
* expose single-model resolution convenience ([ecbe51e](https://github.com/PyModel/antigravity-mcp/commit/ecbe51e8c992e096bb6e57974e7f186ff3aa1124))
* fail over between models on quota exhaustion ([c5b4b85](https://github.com/PyModel/antigravity-mcp/commit/c5b4b85895ea96c13ab2afacb6698230fd38c19f))
* harden the bridge and ship the delegate skill in the package ([#34](https://github.com/PyModel/antigravity-mcp/issues/34)) ([3f049c2](https://github.com/PyModel/antigravity-mcp/commit/3f049c207e5d28bd1d4ddea527a329ab075ed087))
* load runtime config from environment ([48b533a](https://github.com/PyModel/antigravity-mcp/commit/48b533a754a51d9d4dd0b5c8573beafec67e1b6a))
* parse tab-separated agy models listing ([9e8a365](https://github.com/PyModel/antigravity-mcp/commit/9e8a3656aaa4022693aa4557af1ac34739e42c7c))
* provide default runner dependencies ([cb293e2](https://github.com/PyModel/antigravity-mcp/commit/cb293e238698e44bb8dd862bef5c1b44cdc88a14))
* rebrand as Antigravity MCP for coding agents ([#59](https://github.com/PyModel/antigravity-mcp/issues/59)) ([92b1335](https://github.com/PyModel/antigravity-mcp/commit/92b1335057bc9d7047deef2e476fb29bf6baa5d4))
* resolve model chains in preference order ([f1985d0](https://github.com/PyModel/antigravity-mcp/commit/f1985d0de946277f11105b745cdff18ab50dbf0a))
* run agy to completion with error mapping ([f601990](https://github.com/PyModel/antigravity-mcp/commit/f601990f759c83369a1f37008c08212b592b972b))
* scaffold runner types ([ff36c41](https://github.com/PyModel/antigravity-mcp/commit/ff36c41cd8fdc7af70097bc3153fa9472921438b))
* scaffold tool definition shape ([c61c0ab](https://github.com/PyModel/antigravity-mcp/commit/c61c0abff422c329dee8c421f659ab3968651a05))
* spawn agy as a detached process group ([b63dc12](https://github.com/PyModel/antigravity-mcp/commit/b63dc129ead579ff8204a63ac6eac2711a14b1c0))
* support per-tool timeout overrides ([34cfd7a](https://github.com/PyModel/antigravity-mcp/commit/34cfd7a9d54f817ea748ff278d3206e3c2dee6ff))
* track per-model cooldowns for failover ([4793f13](https://github.com/PyModel/antigravity-mcp/commit/4793f1342514aa3c9338a2e04a270568559fce33))
* truncate oversized agy output ([cd207e8](https://github.com/PyModel/antigravity-mcp/commit/cd207e8b25088ef04b7d449854c9e79618317abf))
* wire tools into an MCP server ([84b49f6](https://github.com/PyModel/antigravity-mcp/commit/84b49f6fc481133412f4dee288fc48c5e1e5e46a))


### Bug Fixes

* align skill names and links with Antigravity MCP ([#60](https://github.com/PyModel/antigravity-mcp/issues/60)) ([e6f6713](https://github.com/PyModel/antigravity-mcp/commit/e6f6713dfc7ecf63473e00c7b3db2c6a01590e79))
* fingerprint ignored files and build with esbuild alone ([#38](https://github.com/PyModel/antigravity-mcp/issues/38)) ([5838e36](https://github.com/PyModel/antigravity-mcp/commit/5838e3620ca2f8fe63f009d30ac2b18f221bbbed))
* harden the bridge against edge cases found by an end-to-end audit ([#37](https://github.com/PyModel/antigravity-mcp/issues/37)) ([6cbf208](https://github.com/PyModel/antigravity-mcp/commit/6cbf2084a346515c40e7a1e620e9a1a70c74c645))
* keep the advertised version out of the bundled package.json ([#7](https://github.com/PyModel/antigravity-mcp/issues/7)) ([20735f4](https://github.com/PyModel/antigravity-mcp/commit/20735f484be9e1b4b226029609428035434674d6))
* publish a working install command and stop the version drifting ([#35](https://github.com/PyModel/antigravity-mcp/issues/35)) ([01547b8](https://github.com/PyModel/antigravity-mcp/commit/01547b83192ad0574a27b322377f381ef99e0b79))
* readme ([#19](https://github.com/PyModel/antigravity-mcp/issues/19)) ([d794b72](https://github.com/PyModel/antigravity-mcp/commit/d794b72ab66d1b4b0754f6ef874f6ccf2c7c5867))
* readme ([#20](https://github.com/PyModel/antigravity-mcp/issues/20)) ([6dcc97a](https://github.com/PyModel/antigravity-mcp/commit/6dcc97a2716272012a159a6bb9468bd71604c46d))
* readme ([#21](https://github.com/PyModel/antigravity-mcp/issues/21)) ([f1b3093](https://github.com/PyModel/antigravity-mcp/commit/f1b30933bd8ac975049cd9a8aafb762f1d8e617e))
* readme ([#22](https://github.com/PyModel/antigravity-mcp/issues/22)) ([2930936](https://github.com/PyModel/antigravity-mcp/commit/2930936a178e5caff590fd8595839249f9492775))
* report a follow_up that agy answered from a new conversation ([#36](https://github.com/PyModel/antigravity-mcp/issues/36)) ([bfb4dcf](https://github.com/PyModel/antigravity-mcp/commit/bfb4dcf167f5b7c055770098bfeee5b96e00fd22))
