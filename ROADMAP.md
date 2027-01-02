# Roadmap

This is the status of the CLI roadmap tracked in [issue #4](https://github.com/Divine-mercyx/fortis/issues/4): every common language and package manager, accurate results, and stable installs on every platform.

**Status on 2026-11-10:** all 35 items are built and merged. What remains is setup that only an owner can do: repository settings, store accounts, signing certificates and a tagged release. It is listed under [What's left, and who does it](#whats-left-and-who-does-it).

## Where the CLI stands (0.1.0-beta.14)

New in beta.14, once it's tagged: the Infrastructure and Mobile packs, account-takeover checks in every supported language, the money checks in Go, C#, PHP, Java and Kotlin, `fortis exposure`, `fortis scan --resolve` and `--terraform-plan`, keys named for providers with no key format, release gates, and the hidden-code checks on Enterprise (SUP-OBF-001 to SUP-OBF-006, and `--all-branches`). beta.13 (2026-11-10) is the latest release until then.

- **Secrets:** checked in any file. Covers payment keys (Stripe, Paystack, Flutterwave, Monnify, SeerBit, OPay, Squad), cloud, SaaS and registry tokens, and passwords in database and broker URLs.
- **Dependencies:** lockfiles for JavaScript, PHP, Python, Java, Kotlin, Scala, Go, .NET, Ruby, Rust, Dart, Swift, Elixir, Erlang, Haskell and R are checked against OSV. Findings show the fixed version and the upgrade command.
- **Supply chain:** Docker base images and GitHub Actions.
- **Infrastructure:** its own free rule pack and dashboard tab. Terraform (AWS, Google Cloud, Azure) and Terraform plans, Kubernetes, Helm, Docker Compose, CloudFormation and SAM, Pulumi, and Bicep and ARM files that open admin or database ports to the internet, make storage public, give a database a public address, or put a database on a public load balancer.
- **Mobile:** a free rule pack for Android, iOS, Expo, React Native and Flutter: server secrets in the app, weakened TLS, and no certificate pinning.
- **Fintech code rules:** JavaScript, TypeScript and Python on syntax trees. All ten checks, the account-takeover checks and the money checks also run in Go, C#, PHP, Java and Kotlin.
- **`fortis test` and `fortis access`:** test a running app. Access checks cover writes, GraphQL, and Postman or HAR imports. ZAP runs with or without Docker.
- **Pre-push hook:** works with npm, pnpm, Yarn, Bun, pip, uv, Poetry, a global install, or no Node, in every Windows shell.
- **Distribution:** npm, standalone binaries (Alpine too), a Docker image, a GitHub Action, and `fortis update`.
- **Integrations:** pre-commit, seven CI systems, pull-request comments, JUnit reports, and a VS Code extension.

## Every item

### Secrets

| Issue | What | Landed in |
|---|---|---|
| #5 | Database and broker URLs with embedded passwords | `55364f2` |
| #6 | Stripe keys told apart from Paystack keys | `ca28060` |
| #7 | African payment, KYC and messaging provider keys | #64 |
| #8 | Cloud, SaaS and developer tokens | `7afd63f` |
| #9 | Notebooks, multi-line keys and encoded values | #63 |
| #10 | Optional check of whether a leaked key is still live | #62 |

### Dependencies

| Issue | What | Landed in |
|---|---|---|
| #11 | Bun lockfiles | #61 |
| #12 | Swift Package Manager and CocoaPods | #60 |
| #13 | Elixir, Erlang, Haskell and R | #59 |
| #14 | Python projects that pin by range; `pdm.lock` and `pylock.toml` | #40 |
| #15 | Java, Kotlin and Scala without a hand-made SBOM | #58 |
| #16 | .NET and Go without lockfiles; Go workspaces | #57 |
| #17 | JavaScript edge cases | #56 |
| #18 | The fixed version and the exact upgrade command | `90d6029` |
| #19 | Severity from CVSS when the advisory has no label | #40 |
| #21 | Docker base images and unpinned GitHub Actions | #55 |

### Fintech code rules

| Issue | What | Landed in |
|---|---|---|
| #22 | Syntax-aware analysis | #54 |
| #23 | Python: Django, FastAPI, Flask | #40 |
| #24 | Java and Kotlin: Spring Boot | #53 |
| #25 | PHP: Laravel | #52 |
| #26 | Go and C# | #51 |
| #27 | New checks: money as float, card data, weak references, client amounts | #50 |

### Stability and accuracy

| Issue | What | Landed in |
|---|---|---|
| #20 | Company proxies, offline and air-gapped use, caching | `5b51794` |
| #28 | Install-and-push matrix for every package manager and system | `582185a` |
| #29 | The hook and CLI in every Windows shell | `6b745f0` |
| #30 | Shallow clones, submodules, worktrees, very large repositories | `77b0426` |
| #31 | `fortis doctor` and `.fortis.json` validation | #49 |
| #32 | Real-world corpus, nightly run, false-positive feedback | #48 |

### Distribution and release

| Issue | What | Landed in |
|---|---|---|
| #33 | Smaller standalone binary | #47 |
| #34 | Homebrew, Scoop, winget, Alpine builds, signing, `fortis update` | #46 |
| #35 | Release pipeline: trusted publishing, Node 24 actions, provenance | #45 |

### Integrations, staging tests and repository

| Issue | What | Landed in |
|---|---|---|
| #36 | pre-commit, more CI systems, pull-request comments | #44 |
| #37 | VS Code extension | #43 |
| #38 | Access checks beyond GET, GraphQL and Postman, ZAP without Docker | #42 |
| #39 | Security policy, contributing guide, templates, licence | #41 |

## What's left, and who does it

The code for each of these is merged. Each one waits on an account, a setting or a purchase. The last column is what could be seen from outside on 2026-11-09.

### Release

| What | Who | State |
|---|---|---|
| Release beta.14 (#80): once the nightly run passes again (#118), date the changelog heading, then push the tag `cli-v0.1.0-beta.14` on the merged commit. Check the release run, then try npm, pip, the curl installer, Docker and the GitHub Action on a clean machine | A maintainer who can push tags | Not done. The version, changelog and install examples are set |
| Push the tag `cli-v0.1.0-beta.13`. This builds the binaries, the GitHub release, the Docker image, PyPI wheels, npm and the attestations | A maintainer who can push tags | Done on 2026-11-11: the release run passed, and the GitHub release has every binary, `install.sh` and `SHA256SUMS` |
| Make the container package `ghcr.io/divine-mercyx/fortis` public: the package's settings on GitHub → Change visibility → Public. A first push to ghcr.io is private, so `docker run` and the GitLab and Bitbucket templates, which run in the image, can't pull it | `Divine-mercyx`, as the package's owner | Private on 2026-11-16: ghcr.io refuses an anonymous pull, and the package page isn't public |
| npm: package → Settings → Trusted publishing → GitHub Actions, repository `Divine-mercyx/fortis`, workflow `release-cli.yml` | `divine-fortis`, the only npm maintainer | Not proven. The last three release runs failed, and beta.12 has no release run |
| PyPI: add a pending publisher for `fortis-watchdog`, same repository and workflow, environment `pypi` | Whoever will own the project on pypi.org | Not done. The project doesn't exist, so `pip install fortis-watchdog` fails |
| After the tag: try each install, and check Gatekeeper on macOS and SmartScreen on Windows | A maintainer | Waits on the tag |

### Package managers and signing

Each step is skipped with a notice, and doesn't fail the release, until its secret or repository exists. Signing is the exception: a platform with only some of its secrets set, or one that's malformed, fails the release before anything is built, so a half-finished setup can't ship unsigned binaries. The run's summary says whether each binary is signed.

| What | Who | State |
|---|---|---|
| Create public repositories `Divine-mercyx/homebrew-tap` and `Divine-mercyx/scoop-bucket`. They can be empty: the release makes the first commit, on `main`. A fine-grained `PACKAGE_REPOS_TOKEN` can only be limited to them once they exist | `Divine-mercyx` | Not done: neither existed on 2026-11-17. After each release, the workflow runs the README's `brew install` on macOS and Linux and `scoop install` on Windows, and fails unless each gives the new version |
| Settings → Environments: limit `release` to `cli-v*` tags. Add `PACKAGE_REPOS_TOKEN` (can push to both repositories above) and `WINGET_TOKEN` (classic token, `public_repo` scope) | `Divine-mercyx`, as admin | On 2026-11-16, `release` existed but had no secrets and no deployment rule, so a workflow on any branch could use it |
| Join the Apple Developer Program as an organisation (needs a D-U-N-S number), create a Developer ID Application certificate and an App Store Connect API key, and add the five `APPLE_*` secrets to `release` | Whoever can sign up for the company | Not done: `release` had no secrets on 2026-11-16 |
| Choose a Windows code-signing route, buy the certificate, and add its secrets to `release`. Since June 2023, a new certificate's private key must stay on a hardware token or a cloud signing service, so most CAs no longer give out a PFX file. The workflow signs with `WINDOWS_CERT_PFX_BASE64` and `WINDOWS_CERT_PASSWORD`; a cloud service needs its own signing step, added once it's chosen | Whoever can buy it for the company, then anyone | Not done: `release` had no secrets on 2026-11-16 |

Microsoft reviews the first winget pull request by hand, so `winget install` works once that is accepted.

### VS Code extension

| What | Who | State |
|---|---|---|
| Create a publisher on the VS Code Marketplace, and an account and namespace on Open VSX | Whoever owns the brand | Not done |
| Set `publisher` in `packages/vscode/package.json` to that ID | Anyone, once the ID exists | Still the placeholder `fortis`. On 2026-11-16 that ID was free in both stores, so it can stay if it's the one registered |
| Add the secrets `VSCE_PAT` and `OVSX_PAT`, then push the tag `vscode-v0.1.0` | `Divine-mercyx`, as admin | Not done. The release workflow has never run. It now fails if a secret is missing, creates the Open VSX namespace, and passes only once both stores list the version |

### Repository settings

| What | Who | State |
|---|---|---|
| Turn on private vulnerability reporting (Settings → Code security). `SECURITY.md` sends reporters there | `Divine-mercyx`, as admin | Off on 2026-11-16: the API reports it disabled, so a reporter has no private way in |
| Turn on secret scanning with push protection, and Dependabot alerts (Settings → Code security). Dependabot security updates are optional | `Divine-mercyx`, as admin | Not visible without admin access. No Dependabot pull request has been opened yet |
| Require approval before outside contributors' workflows run (Settings → Actions → General) | `Divine-mercyx`, as admin | Not visible without admin access |
| Protect the default branch (Settings → Rules): require a pull request and the `check` job, and block force-pushes and deletion | `Divine-mercyx`, as admin | Not protected on 2026-11-16: no ruleset and no branch protection |
| Protect `cli-v*` and `vscode-v*` tags (Settings → Rules): only maintainers may create, change or delete them, since pushing one publishes a release | `Divine-mercyx`, as admin | No ruleset on 2026-11-16, so anyone with write access can push one |
| Rename `claude/pensive-hawking-w00waj` to `main`, and point the Render API and dashboard services at it. Then replace the old name in `CONTRIBUTING.md` and `.github/workflows/e2e.yml` | `Divine-mercyx`, as admin, then anyone | Not renamed |

### Now that #61 to #64 are merged

| What | Who |
|---|---|
| #62: run migration `0002_secret_status.sql` with `pnpm db:migrate` when the API deploys. Until then the API accepts `secretStatus` but can't store it | Whoever deploys the API |
| #64: for any provider it leaves unnamed, add a link to its key documentation, or a revoked key, to issue #7. Confirm the Africa's Talking key length the same way | A maintainer |
| 0.1.0-beta.14 is set in `packages/cli/package.json`. Change the changelog heading from "(unreleased)" to the release date, then push the tag | Whoever releases |

### Checks to run once

| What | Who |
|---|---|
| Run each CI template once in a sample repository with a critical finding: GitHub Actions, GitLab, Bitbucket, Azure DevOps, Jenkins, CircleCI, Buildkite. Check that the scan runs, the job fails, and the report (and on GitHub and GitLab the comment) appears where the CLI docs say under "Other CI systems". `tests/ci-templates-run.test.ts` already runs each template's own commands with that system's variables; what's left is the system accepting the file and showing the report. GitLab and Bitbucket wait on the public image above | Whoever holds an account on that system |
| Run the `false-positive-shapes` export against production. It needs `DATABASE_URL`, so the nightly job doesn't run it | Whoever has production database access |
| See a scheduled nightly run close its own issue. Scheduled runs have started on their own every day since 2026-11-10 and passed since 2026-11-14, but GitHub starts them late: between 08:05 and 10:10 UTC, not the 02:30 the cron asks for. Scheduled failures opened #66 and #74, and the report step closed #74 when a manual run passed. No scheduled pass has had an open issue to close yet | `Divine-mercyx`. To see it sooner, open an issue titled `Nightly accuracy run is failing` by hand: the next scheduled pass closes it |

## Known gaps

These are limits of what was built, not missing setup.

- **Exposure checks** connect only to the ports in the service list, and to about twenty well-known admin and file paths on 443, 80, 8080, 8443 and 9000. They cover a ready target's own host name and up to 10 more host names an admin adds, each verified with its own DNS record before Fortis connects to it, at up to four public addresses each. Private and reserved addresses are always refused, and host names are never discovered. Scheduled runs need `CRON_SECRET` on the API and `FORTIS_CRON_SECRET` in the repository; without them the daily job does nothing.
- **Auth checks in Go, C#, PHP, Java and Kotlin** read Go, C#, PHP and Java as syntax trees and follow a handler into the services it calls, up to five calls deep and across files: through fields, constructor parameters, promoted properties, interfaces and their implementations, and Go receiver structs. Kotlin has no bundled grammar, so its classes and calls are read from the text, which is less exact. A call through a dependency-injection container lookup, reflection or a generic factory isn't followed, so review those findings and mark them accepted with that reason. Routes that need a staff role (`[Authorize(Roles|Policy = …)]`, `@PreAuthorize`, `@Secured`, `#[IsGranted]`, an `admin` middleware or path) are skipped: staff acting on a customer's account aren't guessing.
- **Rate-limit check (FX-RATE-001)** looks for a limiter on the route, in its handler, in the services it calls, or across the app. A limit enforced only by a gateway, a WAF or a load balancer outside the repository isn't visible, so mark those findings as accepted with that reason.
- **Infrastructure values from outside the repository:** Terraform values written in CI files, CloudFormation parameter defaults and rendered Helm charts (when Helm is installed) are read, and `--terraform-plan` sees every final value. Values the CI system keeps in its own secrets, remote state and other repositories' modules are only seen through a plan. Pulumi values computed at run time and CloudFormation `!GetAtt` and imports aren't resolved; they're listed under "Not checked", except Pulumi, which isn't listed yet.
- **CocoaPods, Conan and vcpkg:** OSV has no advisories for them. The scan names the packages and says they weren't checked.
- **Java, Kotlin, Scala and .NET without a lockfile:** only direct dependencies are covered unless the scan runs with `--resolve`, which asks the build tool for the full tree and needs the tool installed. An SBOM or a lockfile covers them without it. `dotnet list` doesn't say which package brought a transitive one in, so .NET findings don't name it.
- **Fintech rules in Go, C#, PHP, Java and Kotlin** are line patterns. The charge-amount check follows the client's amount through local variables in the same handler, but not into another method or file, and it reads the common SDK and HTTP shapes (`initialize`, `create`, `charge`, a provider's `/transaction/initialize`), not every client library. The syntax-tree engine covers JavaScript, TypeScript and Python only.
- **Provider keys with no documented format:** Termii, Smile ID, Prembly, VerifyMe, Youverify, Anchor, Sudo, Paga, Remita, Okra and Moniepoint publish no key shape, so a key is named only when it's assigned to a setting with the provider's name (`TERMII_API_KEY`). A bare key in a request body is still caught by the generic checks, without the provider's name. Why each one has no pattern is noted beside `BY_SETTING` in `packages/cli/src/rules/secrets.ts`. Infobip keys are named from their shape.
- **`fortis scan --verify`** is checked nightly against the real Paystack, Stripe and Flutterwave APIs for unknown keys (revoked) and cut-off requests (unknown). A working key reading as live needs test-mode keys in the repository's secrets, and a rate-limited answer is only tested with mocks.
- **macOS and Windows binaries are unsigned** until the certificates above exist, so Gatekeeper and SmartScreen warn on first run.

## Next checks, not built yet

Everything on the earlier list is built: the account-takeover checks in every supported language, the Mobile pack with `fortis mobile` (binary manifests and plists included), the extra infrastructure formats, and exposure checks with admin pages and secret files, on demand, on a schedule and from the CLI. The follow-ups are built too: syntax trees for the Go, C#, PHP, Java and Kotlin auth checks, exposure checks on more verified host names and on ports 8080, 8443 and 9000, values from outside the repository with `--terraform-plan`, the full dependency tree with `--resolve`, and keys for providers with no key format.
