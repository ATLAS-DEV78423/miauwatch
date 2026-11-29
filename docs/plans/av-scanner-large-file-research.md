# AV scanner research: whole-file scans beyond 2 GB

Status: research record only. No code or configuration was changed.

Date: 2026-11-29.

Question: can the watch-once scan gate scan a whole media file larger than 2 GB in a
Docker container on `linux/amd64` and `linux/arm64`, replacing the current ClamAV
rejection ceiling, without giving up real malware detection?

Method: primary sources only — official product docs, source code, man pages, license
pages, and vendor/repositories. Every factual claim below carries its source URL.

## Bottom line

No free/open-source engine was verified that both (a) scans an entire >2 GB media file
and (b) provides AV-grade detection comparable to ClamAV's maintained signature feed.
ClamAV's 2 GiB cap is an explicit, intentionally retained engine limit; YARA/YARA-X
remove the size ceiling but are pattern-matching tools with no vendor-curated AV
signature service. ClamAV's own maintainers state that naive chunking is not an
effective solution. Keep the rejection path for >2 GB files, and make it explicit with
`AlertExceedsMax yes` so a skip can never be mistaken for a clean verdict.

## 1. ClamAV (current baseline)

### 1.1 Which limit is which

| Setting           | Scope                                                                    | Default | Semantics                                                                                                                                                                                                                                                                                                                    |
| ----------------- | ------------------------------------------------------------------------ | ------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `MaxFileSize`     | The input file **and every embedded/extracted file**                     | 100M    | Files above it are skipped. "Technical design limitations prevent ClamAV from scanning files greater than 2 GB at this time." Source: https://github.com/Cisco-Talos/clamav/blob/main/etc/clamd.conf.sample                                                                                                                  |
| `MaxScanSize`     | Total bytes scanned per input (container + extracted + rescanned copies) | 400M    | 1.2.0 raised the ceiling past 4 GB and added `G`/`g` suffixes; `0` means the maximum (~4 GB), not unlimited. Sources: https://blog.clamav.net/2023/08/clamav-120-feature-version-and-111-102.html , https://github.com/Cisco-Talos/clamav/issues/809 , https://github.com/Cisco-Talos/clamav/blob/main/etc/clamd.conf.sample |
| `StreamMaxLength` | INSTREAM **transport** quota per stream                                  | 100M    | Exceeding it makes clamd reply `INSTREAM size limit exceeded`; independent of the engine's file limits. Sources: https://docs.clamav.net/manual/Usage/ClamdProtocol.html , https://github.com/Cisco-Talos/clamav/blob/main/etc/clamd.conf.sample                                                                             |
| `AlertExceedsMax` | Reporting                                                                | no      | Without it, a limit-exceeded file is reported `OK`; with it you get `Heuristics.Limits.Exceeded.MaxFileSize` / `.MaxScanSize` etc. Sources: https://github.com/Cisco-Talos/clamav/blob/main/etc/clamd.conf.sample , https://github.com/Cisco-Talos/clamav/issues/1274                                                        |

`MaxScanSize` and `MaxFileSize` are therefore different things: raising the former to
`10G` does not lift the latter. Sources: https://blog.clamav.net/2023/08/clamav-120-feature-version-and-111-102.html

### 1.2 The 2 GiB cap is hard-coded, not a tunable

- `cl_engine_set_num()` clamps `CL_ENGINE_MAX_FILESIZE` to `INT_MAX - 2`
  (2,147,483,645 bytes) and warns: "scanning files greater than 2147483647 bytes
  (2 GiB - 1) is not supported." In-code comment: "Large file support is large-ly
  untested … at least one of the parsers is bound to behave badly with large files."
  Source: https://github.com/Cisco-Talos/clamav/blob/main/libclamav/others.c
- Maintainer, 2024: "For MaxFileSize, the highest you can set it right now is 2G.
  Anything higher will still get capped at 2G." Source:
  https://github.com/Cisco-Talos/clamav/issues/1274
- Still present in 1.5 (2025). Maintainer declined a feature switch, citing un-upgraded
  32-bit size/offset variables across parsers and a non-configurable max-allocation
  limit (~1 GB); a crash here would become a high-severity CVE. Source:
  https://github.com/Cisco-Talos/clamav/issues/1490
- Tracking issue remains open as an enhancement; maintainer requires an audit of every
  parser's size/offset types before lifting it. Source:
  https://github.com/Cisco-Talos/clamav/issues/344

**FMAP behavior.** FMAP is libclamav's demand-paged mapping layer. `fmap_open_handle()`
takes a `size_t len`, builds a page bitmap, and either anonymous-mmaps the virtual
range (Linux, when `ANONYMOUS_MAP` is enabled) or allocates it with `cli_max_malloc()`;
pages are read in via `pread()` on demand. There is no explicit 2 GB check in FMAP
itself — the cap is applied in the engine/option layer above it, and the practical
limiting factor is the non-configurable max allocation plus un-audited parsers.
Sources: https://github.com/Cisco-Talos/clamav/blob/main/libclamav/fmap.c ,
https://github.com/Cisco-Talos/clamav/issues/1490 ,
https://github.com/Cisco-Talos/clamav/issues/537

**Silent-skip trap.** A >2 GB file scanned with default settings is reported clean
(`Data scanned: 0.00 MB`) — the gate would pass it. `AlertExceedsMax` was buggy for

> 2 GB files until 1.2.1/1.1.3/1.0.4/0.103.11. Sources:
> https://github.com/Cisco-Talos/clamav/issues/344 ,
> https://github.com/Cisco-Talos/clamav/issues/1030 ,
> https://blog.clamav.net/2023/10/clamav-121-113-104-010311-patch.html

**Chunking is explicitly rejected by upstream.** The official Cisco-Talos workaround
tool says: "In case you were wondering if large files could be chunked into smaller
files and then scanned… No. That is not an effective solution to scan large files."
Source: https://github.com/Cisco-Talos/clamav-large-archive-scanner

### 1.3 The official workaround, and why it does not fit

`clamav-large-archive-scanner` (BSD-3-Clause) unpacks **archives** larger than 2 GiB so
their _contents_ can be scanned by clamd. Supported types: TAR, ZIP, ISO, VMDK, TARGZ,
QCOW2. The README states plainly it "will not enable you [to] scan large documents,
graphics, videos, etc." Its Dockerfile is based on the `clamav-debian` image; ISO
mounting requires privileged mode. Source:
https://github.com/Cisco-Talos/clamav-large-archive-scanner

Our targets are decrypted media files, not archives, so this tool is not a solution.

### 1.4 Container, architecture, integration

- Official `clamav-debian` image is multi-arch: amd64, arm64, ppc64le. Source:
  https://github.com/Cisco-Talos/clamav-docker
- RAM guidance is 3 GiB minimum / 4 GiB preferred; daily database reload briefly
  doubles engine memory. Source: https://docs.clamav.net/manual/Installing/Docker.html
- INSTREAM chunking is 4-byte big-endian lengths plus a zero terminator; TCP sockets
  are unencrypted and unauthenticated by clamd. Sources:
  https://docs.clamav.net/manual/Usage/ClamdProtocol.html ,
  https://docs.clamav.net/manual/Usage/Scanning.html
- Integration effort: **zero** for ≤2 GB — the existing `node:net` INSTREAM client in
  `ClamAvService` already matches this protocol. To attempt >2 GB you would only be
  raising limits the engine ignores, while also raising `StreamMaxLength`; this does
  not remove the hard cap.

## 2. YARA / YARA-X — removes the cap, but is not an AV engine

- YARA "creates descriptions of malware families … based on textual or binary
  patterns"; it is a pattern-matching tool for researchers, not a malware-detection
  service with a vendor signature feed. License BSD-3-Clause; now in maintenance mode.
  Sources: https://yara.readthedocs.io/en/stable/ , https://github.com/VirusTotal/yara
- YARA-X is the Rust rewrite (BSD-3-Clause), 99% rule-compatible, with C/C++, Python
  and Go APIs. Source: https://github.com/VirusTotal/yara-x ,
  https://virustotal.github.io/yara-x/
- **Whole-file >2 GB:** `yr_rules_scan_file()` memory-maps the whole file and hands a
  single buffer to `yr_rules_scan_mem()`; no documented 2 GB ceiling, so on 64-bit the
  size cap is absent. Caveats: address-space/RAM pressure, a `timeout` argument in
  seconds, and streaming via `yr_scanner_scan_mem_blocks()` can miss patterns that
  cross block boundaries. Sources: https://github.com/VirusTotal/yara/blob/master/libyara/rules.c ,
  https://yara.readthedocs.io/en/stable/capi.html ,
  https://github.com/VirusTotal/yara/issues/1994 ,
  https://github.com/VirusTotal/yara/issues/33
- **Rule sets exist:** `Yara-Rules/rules` (GPL-2.0, community curated) and YARA Forge
  (weekly automated releases aggregating 45+ vetted repos, core/extended/full tiers).
  Neither is an AV signature feed with vendor false-positive vetting or a signed
  daily update channel comparable to ClamAV's CVD. Sources:
  https://github.com/Yara-Rules/rules , https://github.com/YARAHQ/yara-forge
- **Container/arm64:** no official YARA or YARA-X Docker image was found in this
  research; a custom image and rule-update job would be needed. arm64 runtime support
  is **not verified**. Integration effort is high: no daemon/protocol, so embed
  libyara/yara-x or invoke a CLI, plus rule compilation, update, and FP triage.
- **Semantic traps:** a rule match is not an infection verdict. The current gate
  deletes on `FOUND`, so adopting raw YARA matches would turn false positives into
  data loss. ClamAV docs warn that false positives happen and deletion is generally
  a bad idea. Source: https://docs.clamav.net/manual/Usage/Scanning.html

## 3. rspamd — not a file scanner

- Rspamd is a spam-filtering framework for MTAs; its antivirus module delegates to
  external scanners (ClamAV via INSTREAM, Sophos SAVDI, Kaspersky, Avira, hash lookups,
  ICAP) and has `max_size`/`min_size` options to skip large messages. License Apache
  2.0; image `rspamd/rspamd`. Sources: https://rspamd.com/doc/ ,
  https://rspamd.com/doc/modules/antivirus.html
- It scores **email/mime parts**, not arbitrary media files on disk, and inherits
  whatever size limit the delegated engine has. Not a candidate. Source:
  https://rspamd.com/doc/modules/antivirus.html

## 4. Commercial engines

No vendor documentation reviewed states a whole-file >2 GB limit or a guarantee for
such files; that is **not verified**, not confirmed absent. None offers a free
home/hobby Linux file-scanning license.

| Engine      | >2 GB whole file                                                                                                                                                                                                                                                                                                                                                                                    | Scan style / container                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               | License / home use                                                                                                                                                                                                                                                               | Integration & traps                                                                                               |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Sophos      | Not documented. Legacy SAV for Linux reached EOL 2023-07-20; current product is Sophos Protection for Linux. Source: https://www.sophos.com/en-us/content/product-lifecycle                                                                                                                                                                                                                         | On-demand scans run on the host agent, not as a file-scanning container; official KB says on-access scanning of files _inside_ Docker containers is unavailable. A Docker image exists only for Sophos Linux Sensor (runtime EDR telemetry). Sources: https://docs.sophos.com/central/customer/help/en-us/PeopleAndDevices/ProtectDevices/ServerProtection/SophosProtectionLinux/index.html , https://community.sophos.com/sophos-endpoint/f/discussions/140567/sophos-installation-on-docker-container-for-scanning-file-to-get-scan-result , https://docs.sophos.com/esg/sls/help/en-us/gettingStarted/installSensor/KB0010071-Installing_SLS_on_Docker/index.html | Commercial; no free home Linux AV found. A community report cites a 100 MB cap on the Intelix REST API — user report, not official documentation. Source: same community thread above.                                                                                           | Cloud-managed policies, not a simple REST verdict endpoint; host fanotify model fits poorly in a sidecar.         |
| Bitdefender | Not documented. GravityZone Container Security uses antimalware + EDR in a **privileged** Ubuntu 20.04 "Security Container" running BEST for Linux, or a host agent. Sources: https://www.bitdefender.com/business/support/en/77209-398421-container-security.html , https://www.bitdefender.com/business/support/en/77212-527826-container-protection--deployed-through-a-security-container-.html | On-access and scheduled scans of host/container workloads; container image scanning is a separate CI/CD tool. Source: https://www.bitdefender.com/en-us/blog/businessinsights/whats-new-gravityzone-august-2025                                                                                                                                                                                                                                                                                                                                                                                                                                                      | Paid add-on license; Linux consumes server seats; no hobby tier. Sources: https://www.bitdefender.com/business/support/en/77212-157515-bitdefender-endpoint-security-tools-for-linux-quick-start-guide.html , same Container Security page.                                      | GravityZone Control Center integration; privileged container and arm64 image availability unverified.             |
| ESET        | Not documented. ESET Endpoint/Server for Linux supports x86-64 desktop/server distros only in the cited help; container security is host real-time protection, not a scanner image. Sources: https://help.eset.com/eeau/13.0/en-US/system_requirements.html , https://help.eset.com/essl/13.2/en-US/container_security.html                                                                         | Host agent with real-time and on-demand scans; no official scanner container found.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | License key required; EULA restricts Home Edition to private/non-commercial use, and an ESET administrator states no Linux home-user solution is offered. Sources: https://help.eset.com/eeau/12.1/en-US/eula.html , https://forum.eset.com/topic/35580-eset-essential-for-linux | Commercial activation/license management; arm64 not listed.                                                       |
| Kaspersky   | Not documented. KESL has a **container application** with a REST API including "Scan file request" and "Request to scan multiple files", plus Docker image scanning; docs mention Arm architecture requirements. Sources: https://img.kaspersky.com/oh/KES4Linux/12.1.0/en-US/KES4Linux-12.1.0-en-US.pdf , https://www.kaspersky.com/blog/linux-security-hybrid-cloud/41259                         | Containerised scanner with REST API; Docker/CRI-O/Podman integration. Source: https://support.kaspersky.com/KES4Linux/12.3.0/en-US/263901.htm                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | Container Scan needs a license that includes the function; commercial. Source: same KESL help PDF.                                                                                                                                                                               | REST API needs auth/token handling and a vendor console; arch of the shipped container image is **not verified**. |

## 5. Recommendation

1. **Keep the rejection ceiling.** No free/OSS option was verified that scans a whole
   > 2 GB media file _and_ offers AV-equivalent detection. ClamAV cannot; YARA can scan
   > the bytes but is not a maintained AV signature service. Upstream explicitly says
   > chunking is not effective, and the official large-file helper excludes video.
2. **Make the skip loud.** Set `AlertExceedsMax yes` in `clamd.conf` and treat
   `Heuristics.Limits.Exceeded.*` as an infrastructure/incomplete-scan outcome (fail
   closed, keep the file), never as `OK`. Sources:
   https://github.com/Cisco-Talos/clamav/blob/main/etc/clamd.conf.sample ,
   https://github.com/Cisco-Talos/clamav/issues/1274
3. **If >2 GB scanning becomes a hard requirement**, the only credible path is a paid
   commercial engine trial with an explicit vendor answer on >2 GB files, followed by
   a real scan test on both architectures. Budget for privileged containers or host
   agents and license management.
4. **Do not** swap in raw YARA rules as a drop-in AV replacement in the delete-on-FOUND
   gate: matches are indicators, not infection verdicts.

## 6. Explicitly not verified

- No live scan of a >2 GB file was run; no `clamav-debian`, YARA, or vendor container
  was started; no arm64 runtime test was performed.
- Whether `StreamMaxLength` can be configured above 2 GB (the protocol says chunk
  lengths are 32-bit and the total is bounded by `StreamMaxLength`; the config-parser
  behaviour above 2 GB was not checked). Source:
  https://docs.clamav.net/manual/Usage/ClamdProtocol.html
- Exact runtime behaviour of ClamAV's max-allocation limit for a >2 GB media file if
  the engine cap were patched out (reported ~1 GB, non-configurable).
- Any commercial vendor's actual >2 GB behaviour, arm64 image manifests, API auth
  details, pricing, or home/hobby eligibility beyond the quoted EULA/license pages.
- False-positive rates of the cited YARA rule sets on real media files.
