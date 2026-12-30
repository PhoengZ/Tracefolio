# ADR-001: การย้าย Tracefolio MCP Server สู่ TypeScript/Node.js Single-File Bundle (แนวทาง A), การประเมินความเสี่ยง และแผน Hybrid Migration

- **สถานะ (Status):** Completed & Cut Over (เผยแพร่ `@phaolap/tracefolio-mcp@0.3.1` ผ่าน npm OIDC Trusted Publishing + SLSA Provenance, ย้าย manifests เป็น `npx -y @phaolap/tracefolio-mcp`, เก็บ Python legacy ไว้ที่ git tag `v0.2.5-python-final` และลบโค้ด Python legacy ออกจาก `main` แล้ว)
- **วันที่ (Date):** 2026-12-29 (Completed 2026-12-30)
- **ผู้ตัดสินใจ (Decision Owner):** Project Owner
- **ขอบเขต (Scope):** MCP Server Runtime ([src/tracefolio/mcp_server.py](../src/tracefolio/mcp_server.py)), Plugin Distribution Manifests ([.mcp.json](../.mcp.json), [mcp.json](../mcp.json), [mcp_config.json](../mcp_config.json)), และความเข้ากันได้ของข้อมูลผู้ใช้ใน `~/.tracefolio/`

---

## 1. Architecture Decision Record (ADR)

### 1.1 บริบทและปัญหา (Context)

Tracefolio ออกแบบมาให้เป็น **Local-First, Zero-Backend AI Agent Plugin** เพื่อรักษาความเป็นส่วนตัวของโค้ด, ข้อมูล evidence, และ OAuth token ให้ทั้งหมดอยู่บนเครื่องของผู้ใช้ (`~/.tracefolio/` และ OS Keyring) โดยไม่ Host MCP Server บนคลาวด์

อย่างไรก็ตาม สถาปัตยกรรมปัจจุบันที่รัน Python MCP Server ผ่าน `uvx --from git+https://github.com/PhoengZ/Tracefolio tracefolio-mcp` สร้างแรงเสียดทานสูงในการติดตั้ง:
- ผู้ใช้ต้องติดตั้ง **Python 3.12+** และ **`uv`** ไว้บน `PATH` ของระบบก่อนติดตั้ง Plugin
- สภาพแวดล้อมของแต่ละเครื่องต่างกัน (Windows/macOS/Linux, `PATH` ที่ AI Host มองเห็นไม่ตรงกับ Terminal) ทำให้ติดตั้ง Plugin ทีเดียวแล้วยังใช้งานไม่ได้ทันที
- การ Compile เป็น Native Binary (`.exe` / Mach-O) โดยไม่ทำ Code Signing + Apple Notarization เสี่ยงถูก Windows Defender / SmartScreen และ macOS Gatekeeper บล็อกเงียบ ๆ ผ่าน `stdio` ซึ่งส่งผลเสียต่อความน่าเชื่อถือของ Plugin ที่ต้องเข้าถึงไฟล์และ Git ในเครื่อง

### 1.2 การตัดสินใจ (Decision)

**ตัดสินใจเลือกแนวทาง A: ย้าย MCP Server จาก Python ไปเป็น TypeScript / Node.js ที่ Bundle ด้วย `esbuild` เป็นไฟล์เดียว (`dist/server.mjs`) และแจกจ่ายผ่าน `npx -y tracefolio-mcp` (พร้อมต่อยอดเป็น `.mcpb` สำหรับ Claude Desktop ในอนาคต)**

**เหตุผลหลักที่เลือกแนวทาง A:**
1. **Cross-Platform ด้วย Config เดียวทุก Host:** ไฟล์ `.mcp.json`, `mcp.json`, และ `mcp_config.json` ใช้คำสั่งเดียวกัน 100% ทั้ง Windows, macOS (Intel/Apple Silicon), และ Linux (`"command": "npx", "args": ["-y", "tracefolio-mcp"]`) โดยไม่ต้องพึ่งตัวแปร path เฉพาะค่าย
2. **ไม่ต้องลง `uv` หรือ Python สำหรับ Core Portfolio Workflow:** กลุ่มผู้ใช้ AI Coding Agent (Claude Code, Cursor, Antigravity, VS Code) ส่วนใหญ่มี Node.js อยู่ในเครื่องหรือในตัว Host อยู่แล้ว
3. **ความน่าเชื่อถือสูงและไม่ต้องเสียค่า Code Signing:** รันผ่าน `node` runtime ของเครื่อง จึงไม่โดน Windows Defender False Positive หรือ macOS Gatekeeper บล็อก อีกทั้งโค้ดที่ bundle ยังตรวจสอบ (audit) และทำ Reproducible Build ได้ง่าย
4. **ไม่กระทบชั้น Plugin Markdown:** ไฟล์ `skills/*/SKILL.md`, `commands/*.md`, `rules/AGENTS.md` และ `tools/work-feedback.html` เป็นภาษาอิสระอยู่แล้ว ไม่ต้องเปลี่ยนโครงสร้าง

### 1.3 ขอบเขตที่เปลี่ยนแปลง vs สิ่งที่คงเดิม

| องค์ประกอบ | สถานะในการย้าย | หมายเหตุ |
| :--- | :--- | :--- |
| `skills/`, `commands/`, `rules/AGENTS.md` | **คงเดิม 100%** | ใช้ MCP tool names และ JSON contract เดิม |
| รูปแบบข้อมูลใน `~/.tracefolio/` | **คงเดิม 100%** | บังคับ Backward Compatible กับ state/evidence/work เดิม |
| Core MCP Server (13 Tools + `get_profile`, `save_profile`, `check_layout`) | **ย้ายเป็น TypeScript** | Bundle ด้วย `esbuild` เป็น single `.mjs` file |
| `resume_render(action="render")` | **Decoupled (Optional External Toolchain)** | ปัจจุบันเรียก `rendercv` ผ่าน subprocess อยู่แล้ว ไม่ต้องยัดลง Core Bundle |

---

## 2. การประเมินความเสี่ยง (Comprehensive Risk Assessment)

จากการตรวจสอบซอร์สโค้ดจริงของ Tracefolio พบความเสี่ยงหลัก **9 ประเด็น** แบ่งตามระดับผลกระทบ (Severity) และโอกาสเกิด (Likelihood) ดังนี้:

| ID | ความเสี่ยง | ระดับความรุนแรง | โอกาสเกิด | จุดอ้างอิงในโค้ดปัจจุบัน | แนวทางลดความเสี่ยง (Mitigation) |
| :---: | :--- | :---: | :---: | :--- | :--- |
| **R1** | **Content-Addressed Digest & Canonical JSON ไม่ตรงกับ Python** (ทำให้เปิด evidence เดิมแล้วพังด้วย `evidence_integrity`) | **Critical** | **High** | `state.py:228-263`, `sources/base.py:64-86` | เขียนฟังก์ชัน `canonicalJson()` ให้ตรงกับ Python `json.dumps(..., sort_keys=True, ensure_ascii=False, separators=(",", ":"))` แบบ Unicode code-point order และบังคับ Golden Fixture Parity Test ใน CI |
| **R2** | **`policy.json` Redaction Epoch Hash เพี้ยน** (ทำให้เปิด state เดิมไม่ได้เลย โดน `privacy_policy_changed`) | **Critical** | **High** | `workspace.py:183-185`, `state.py:143-147` | Python ใช้ `json.dumps(sorted(extra_redactions))` **แบบมีช่องว่างหลังจุลภาค `", "` และ `ensure_ascii=True`** ซึ่งต่างจาก `JSON.stringify()` ของ JS! ต้องจำลองสูตร Python ให้ตรงทุก byte |
| **R3** | **OS Keyring อ่าน Token เดิมที่ Python เก็บไว้ไม่ได้ (โดยเฉพาะ Windows)** | **High** | **High** | `auth/github_oauth.py:36-65, 143-196` | Python `keyring` บน Windows (`WinVaultKeyring`) เข้ารหัสลับแบบ UTF-16LE ใน Windows Credential Manager ซึ่งอาจอ่านไม่ตรงกับ wrapper ฝั่ง Node; ต้องทดสอบ interop จริงทั้ง 3 OS และออกแบบ fallback ให้แจ้งผู้ใช้ล็อกอินใหม่แบบนุ่มนวล (15 วินาทีผ่าน Device Flow, **ไม่สูญเสียข้อมูลงาน**) |
| **R4** | **Source / Project Fingerprint ไม่ตรงกัน** (ทำให้ `portfolio_status` แจ้ง `configuration_changed` และ `proposal_apply` พังด้วย `stale_proposal`) | **High** | **Medium** | `collection.py:23-52`, `proposals.py:107-111` | คง logic การตัด default fields (`collection_mode == "commits"`, empty `measurement_paths`) และลำดับ field ใน `source_fingerprint()` / `project_fingerprint()` ให้ตรงกับ Python 100% |
| **R5** | **PDF Text Extraction Drift ระหว่าง `pypdf` กับไลบรารีฝั่ง JS** (`pdfjs-dist` / `unpdf`) | **Medium** | **High** | `sources/pdfs.py:21-49` | Evidence PDF ที่เก็บไปแล้วจะยังอ่านได้ 100% (verify จาก stored text) แต่หาก re-collect PDF เดิมจะได้ข้อความ/ช่องว่างต่างไปเล็กน้อยทำให้ได้ `evidence_id` ใหม่; ป้องกันโดยยึด settled cursor เดิมไม่ re-collect ซ้ำ และกำหนด normalization rule ที่สม่ำเสมอ |
| **R6** | **`resume_render(action="render")` ยังผูกกับ `rendercv[full]` (Python/Typst)** | **Medium** | **High** | `resume.py:617-704` | แยกส่วน `get_profile`, `save_profile`, และ `check_layout` (PNG decoder เป็น pure `zlib` อยู่แล้ว ย้ายเป็น Node `node:zlib` ได้เลย) เข้า Core TS ส่วน `render` ให้คงเป็น optional external runner (`rendercv` CLI / `uvx` on-demand หรือย้ายไป Typst binary ตรงในอนาคต) |
| **R7** | **ผู้ใช้บางส่วนไม่มี `node`/`npx` หรือมี Node เวอร์ชันเก่าเกินไป** | **Medium** | **Low–Medium** | `.mcp.json`, `mcp.json`, `mcp_config.json` | กำหนดเป้าหมาย `Node >= 20` (LTS ที่มี `fetch` และ `node:crypto` ในตัว ไม่ต้องพึ่ง polyfill), ลด dependency ภายนอกให้เหลือน้อยที่สุด, และจัดทำ `.mcpb` (`"type": "node"`) ควบคู่สำหรับ Claude Desktop |
| **R8** | **ความแตกต่างของ Regex / Path Matching / Symlink Guard ระหว่าง Python กับ Node** | **Medium** | **Medium** | `privacy.py:20-137`, `workspace.py:30-46` | Python ใช้ `fnmatchcase`, `re` flags (`(?im)` inline flags ซึ่ง JS RegExp ไม่รองรับ inline `(?i)`!), และ `Path.resolve()` ต้องแปลง Regex ทั้งหมดใน `privacy.py` และ `sources/base.py` เป็น JS RegExp ที่เทียบเท่าพร้อม unit test ทุก pattern |
| **R9** | **ภาระดูแลสอง Codebase ช่วงเปลี่ยนผ่าน (Dual-Maintenance & Drift)** | **Medium** | **Medium** | `src/tracefolio/` + TS codebase ใหม่ | ประกาศ **Feature Freeze** บน Python Core ระหว่างการย้าย (รับเฉพาะ critical bugfix) และกำหนดกรอบเวลาการย้ายราย Phase ให้ชัดเจน ไม่ปล่อยค้างเป็น Hybrid ถาวร |
| **R10** | **64-bit `st_mtime_ns` Integer Precision Loss ใน JS `JSON.parse()`** (ทำให้ `LocalDirectoryProvider.check_updates()` มองว่าทุกไฟล์เปลี่ยนตลอดเวลา) | **High** | **High** | `sources/local_directory.py:36-38`, `state.py:163-169` | Python เก็บ nanosecond 19 หลัก (เกิน `Number.MAX_SAFE_INTEGER` 16 หลัก) — ฝั่ง TS ต้องใช้ **Node >= 22 LTS** อ่านด้วย `JSON.parse` `context.source` reviver เป็น `BigInt` และ serialize กลับเป็น raw integer digits ตรง ๆ (**พิสูจน์แล้วผ่านใน PoC A5 & B3**) |

---

## 3. การวิเคราะห์ความเข้ากันได้กับข้อมูลเดิม (Backward Compatibility Analysis)

**คำตอบสรุป: เป็นไปได้ 100% ที่ระบบ TypeScript ใหม่จะอ่านและทำงานต่อจากงานที่เคยสรุปไว้, immutable generations, และ evidence เดิมใน `~/.tracefolio/` ได้โดยไม่ต้องเริ่มต้นใหม่** — แต่ต้องบังคับใช้ **Strict Parity Contract** ใน 5 จุดต่อไปนี้

### 3.1 ตารางตรวจสอบความเข้ากันได้รายไฟล์ใน `~/.tracefolio/`

| ไฟล์ / โครงสร้างข้อมูล | ความเข้ากันได้ | รายละเอียดทางเทคนิคและจุดที่ต้องระวัง |
| :--- | :---: | :--- |
| `~/.tracefolio/workspace.json` | **100% Compatible** | JSON มาตรฐาน (`RouteRegistry`) — อ่าน/เขียนด้วย Zod schema ที่ตรงกับ `contracts/routes.py` และคง `extra="forbid"` / default values เดิม |
| `~/.tracefolio/state/policy.json` | **Compatible (ต้อง Match สูตร Hash)** | **จุดอันตราย (R2):** Python คำนวณ `epoch` ด้วย `json.dumps(sorted(extra_redactions))` ซึ่งมี space หลัง comma (`["a", "b"]`) และ escape non-ASCII (`\uXXXX`) — ฝั่ง TS **ห้าม**ใช้ `JSON.stringify()` ตรง ๆ ต้องเขียน helper ที่ให้ output ตรงกับ Python ทุก byte |
| `~/.tracefolio/state/evidence/ev-*.json` | **Compatible (ต้อง Match Canonical JSON)** | **จุดอันตราย (R1):** `read_evidence()` ตรวจ `evidence_id == "ev-" + sha256(canonical(body))` ทุกครั้งที่อ่าน ต้องรองรับทั้ง canonical format ปัจจุบัน (`sort_keys=True, ensure_ascii=False, separators=(",", ":")`), การตัด `supersedes_evidence_id: null`, และ `_LEGACY_EVIDENCE_OMITTABLE_DEFAULTS` (`supersedes_evidence_id`, `evidence_type: "code"`) |
| `~/.tracefolio/state/projects/<id>/CURRENT` และ `revisions/<rev>/state.json` | **100% Compatible** | JSON pointer + `AnalysisLedger` + atomic temp-file rename (`os.replace` ↔ `fs.renameSync`) ต้องรักษา `route_fingerprint` และ `sources.<id>.fingerprint` ให้ตรงกับ Python (R4) |
| `~/.tracefolio/state/projects/<id>/generations/<gen>/{project.json, works/*.json}` | **100% Compatible** | Immutable JSON files — งานที่สรุปและยืนยันไว้แล้ว (`user_reviewed` / `record_revision`) สามารถอ่าน แสดงผลใน `portfolio_summarize` และแก้ไขต่อใน Round 2+ (`evidence_edit`) ได้ทันที |
| `~/.tracefolio/state/locks/<id>` และ `~/.tracefolio/.workspace.lock` | **100% Compatible (Shared Lock Protocol)** | ใช้การสร้างโฟลเดอร์แบบ atomic (`mkdir` โดยไม่ใช้ `recursive`) ซึ่งทำงานเหมือนกันระดับ OS syscall ทั้ง Python และ Node.js ทำให้ **รันแบบ Hybrid ร่วมโฟลเดอร์เดียวกันได้อย่างปลอดภัย** |
| `~/.tracefolio/state/packets/<id>/packet.json` | **100% Compatible** | JSON schema (`InvestigationPacket`) พร้อม `packet_digest` ที่ใช้ `canonical()` เดียวกัน |
| `~/.tracefolio/profile.yaml` และ `~/.tracefolio/resumes/` | **100% Compatible** | YAML มาตรฐาน + โฟลเดอร์ `Resume-<slug>/` และ PNG pixel layout check (ย้าย pure-stdlib PNG decoder ใน `resume.py` มาใช้ `node:zlib` ได้ 100%) |
| **OS Keyring (`tracefolio-github-oauth`)** | **Partial / OS-Dependent (R3)** | macOS Keychain และ Linux Secret Service ใช้งานร่วมกันได้ง่ายกว่า Windows Credential Manager (UTF-16LE blob ของ `WinVaultKeyring`); หากอ่านไม่ได้ให้ถือว่า unauthenticated แล้วให้ผู้ใช้รัน `/tracefolio:setup` ใหม่ 1 ครั้ง (**ไม่มีข้อมูล portfolio/evidence หาย**) |

### 3.2 จุดปลีกย่อยทางเทคนิคที่ฝั่ง TS ต้องห้ามพลาด (Byte-Level Parity Rules)
1. **Unicode Code-Point Key Sorting:** Python `sort_keys=True` เรียงตาม Unicode code point ไม่ใช่ UTF-16 code unit (ต่างจาก `Array.prototype.sort()` ของ JS เมื่อเจออักขระนอก BMP)
2. **Inline Regex Flags ใน `privacy.py`:** Pattern อย่าง `(?im)\b(?:password|secret|...)` และ `(?i)\b(?:https?|...)` ใช้ไม่ได้ใน JS `RegExp` ต้องแยก flag `'im'`, `'i'`, `'g'` ออกมาอย่างถูกต้อง และทดสอบ parity กับ input ที่มี credential, Windows path, POSIX path, URL, และ email
3. **Number Formatting & UTC Timestamps:** `contracts/common.py` ใช้ ISO-8601 ลงท้ายด้วย `Z` (`utc_now` ระดับ microsecond, `to_utc` ระดับ second) และไม่มี floating-point field ในโครงสร้างที่ถูก hash ยกเว้นต้องระวังการ serialize ค่า `null` vs `undefined` ให้ตรงกับ Pydantic `model_dump(mode="json")`

---

## 4. การประเมิน Hybrid Migration (ย้ายแบบไม่ Forklift)

### 4.1 ทำ Hybrid Migration ได้ไหม?

**ได้ และเหมาะมากสำหรับโปรเจกต์นี้** ด้วยเหตุผลเชิงสถาปัตยกรรม 3 ข้อ:
1. **MCP เป็น Tool-Level Boundary ที่สะอาด:** Tracefolio มี 14 tools แยกหน้าที่ชัดเจนผ่าน JSON-RPC `stdio` สามารถย้ายทีละกลุ่ม tool ได้โดยที่ AI Host และ `skills/` ไม่รู้เลยว่าเบื้องหลังรันด้วย TS หรือ Python
2. **Shared On-Disk State + Atomic Locks:** ทั้ง Python และ TypeScript ใช้ไฟล์ JSON/YAML และ `mkdir` directory lock แบบเดียวกันใน `~/.tracefolio/` จึงสลับไปมาระหว่าง engine ได้โดยไม่ทำลาย state
3. **ใช้ Strangler Fig Pattern ได้ตรงตำรา:** ให้ TypeScript MCP Server เป็นตัวรับคำขอ (Router) ด้านหน้า จัดการ tool ที่ย้ายเสร็จแล้วด้วยตัวเอง และ **ส่งต่อ (proxy) เฉพาะ tool ที่ยังไม่ย้ายไปยัง Python `tracefolio-mcp` subprocess แบบ lazy** (เปิด subprocess เฉพาะเมื่อมีการเรียก tool ที่ยังไม่ย้ายเท่านั้น)

```mermaid
flowchart LR
    Host["AI Host (Claude Code / Cursor / Antigravity)"] <-->|"JSON-RPC 2.0 (stdio)"| Router["TS MCP Router (Single Bundle .mjs)"]
    Router -->|"Migrated Tools (Native TS)"| Native["TS Core Modules (State / Portfolio / Auth / Edit / Collect)"]
    Router -->|"Unmigrated Tools (Lazy Proxy during Phase 2)"| PySidecar["Python tracefolio-mcp Subprocess"]
    Native <-->|"Shared Atomic Locks + Parity JSON"| Storage["~/.tracefolio/ (workspace.json, state/, profile.yaml)"]
    PySidecar <-->|"Shared Atomic Locks + Parity JSON"| Storage
    Native -.->|"Optional render action only"| RenderCV["External RenderCV / Typst Runner"]
```

> **ข้อเท็จจริงสำคัญที่ต้องยอมรับในช่วง Hybrid (Phase 2):**
> ตราบใดที่ยังมีบาง tool ที่ proxy กลับไปหา Python sidecar ผู้ใช้ที่เรียกใช้ tool นั้น **จะยังต้องมี `uv`/Python ในช่วงทดสอบ Hybrid อยู่** ประโยชน์เรื่อง "Zero `uv` 100%" จะเกิดขึ้นสมบูรณ์เมื่อจบ **Phase 3 (Core 13 Tools ย้ายครบเป็น TS)** แต่ข้อได้เปรียบมหาศาลของ Hybrid คือ **คุณสามารถทดสอบความเสถียรของระบบ TS ใหม่บนข้อมูลจริงทีละชั้น พร้อมสลับกลับ Python ได้ทันทีภายใน 1 วินาทีโดยไม่ต้องเสี่ยง Forklift พังทั้งระบบ**

### 4.2 แผนการย้ายระบบ 5 ระยะ (Phased Hybrid Rollout)

#### Phase 0: Contract Freeze & Golden Parity Harness (เตรียมฐาน — ยังไม่แตะผู้ใช้)
- **งานที่ทำ:**
  - ประกาศ Feature Freeze ฝั่ง Python (รับเฉพาะ bugfix)
  - สร้างชุด **Golden Parity Fixtures** จาก Python (ครอบคลุม `workspace.json`, `policy.json` ที่มีทั้ง ASCII และ Thai/Unicode `redact_values`, `ev-*.json` ทั้งแบบ legacy และ v0.2.3+, `state.json`, `project.json`, `works/*.json`, `packet.json`, `profile.yaml`, และ PNG ตัวอย่าง)
  - เขียนสเปก `canonicalJson()`, `pythonEpochJson()`, และ Regex Redaction Test Suite ที่ทั้ง Python และ TS ต้องได้ผลลัพธ์ **ตรงกันระดับ Byte**
- **Exit Criteria:** CI รัน cross-language parity test ผ่าน 100% สำหรับ hashing, privacy redaction, และ schema validation

#### Phase 1: TS Read-Only Core & Shadow Dual-Run Testing (ทดสอบความเสถียรแบบไม่เสี่ยงแก้ข้อมูล)
- **Tools ที่ย้ายเป็น TS (Read-Only):**
  1. `portfolio_summarize` (รวม `view="brief"` / `view="full"` ก่อนเปิด `include_authorship_audit`)
  2. `portfolio_status` (กรณี `check_updates=False`)
  3. `source_manage(action="list")`
  4. `resume_render(action="get_profile" | "check_layout")`
- **การทดสอบความเสถียร:**
  - เพิ่มโหมดทดสอบ `TRACEFOLIO_SHADOW_VERIFY=1` (สำหรับ dev/beta tester): รันทั้ง TS และ Python เทียบ JSON output กันแบบเงียบ ๆ และบันทึก diff ลง `stderr` หากมีจุดต่างแม้แต่ field เดียว
- **Exit Criteria:** ทดสอบกับ workspace จริงที่มีผลงานและ evidence เดิมแล้วได้ diff = 0 ในทุก read-only tool

#### Phase 2: Hybrid Strangler Router & Write-Path Migration (ย้ายทีละกลุ่ม พร้อม Kill-Switch)
- **กลไกควบคุมความเสี่ยง:** เพิ่ม env flag `TRACEFOLIO_ENGINE=python|hybrid|ts` (ค่าเริ่มต้นของ release หลักยังเป็น `python` จนกว่า Phase 2 จะนิ่ง แล้วเปิด beta เป็น `hybrid`)
- **ลำดับการย้าย Tools ใน Hybrid Router:**
  - **Wave 2A (Workspace & Auth):** `github_auth_start`, `github_auth_complete`, `github_auth_status`, `github_list_repos`, `source_connect_github`, `source_connect_directory`, `source_manage`, `resume_render(save_profile)`
  - **Wave 2B (State Mutations & Audit):** `evidence_edit` (Round 2+ immutable generations), `proposal_apply`, `investigation_packet(create)`, `portfolio_summarize(include_authorship_audit=True)`
  - **Wave 2C (Collectors & Live Status):** `portfolio_status(check_updates=True)`, `evidence_collect` (`local_git`, `local_directory`, `github_api`, `notebooks`, `pdfs`), `investigation_packet(context)`
- **Exit Criteria:**
  - ทุก Wave ต้องผ่าน Round-Trip Compatibility Test: **Python เขียน → TS อ่าน/แก้ → Python อ่านกลับได้ไม่ error** และ **TS เขียน → Python อ่านได้ไม่ error**
  - ไม่มี error `evidence_integrity`, `privacy_policy_changed`, หรือ `stale_proposal` บนชุด test real-world repos

#### Phase 3: Full Core TS Cutover & Zero-`uv` Release (ปลดล็อกเป้าหมายหลัก)
- **งานที่ทำ:**
  - ย้ายครบ 13 Core Tools + 3 actions ของ `resume_render` (`get_profile`, `save_profile`, `check_layout`) บน TS 100%
  - แยก `resume_render(action="render")` ให้เรียก `rendercv` CLI แบบ optional on-demand (แจ้งคำแนะนำติดตั้งชัดเจนเฉพาะตอนที่ผู้ใช้สั่งสร้าง PDF หรือต่อยอดใช้ Typst standalone binary ในอนาคต)
  - Bundle ด้วย `esbuild` เป็นไฟล์เดียว `dist/server.mjs` และ publish npm package `tracefolio-mcp` (พร้อม GitHub Actions Provenance / Attestation)
  - อัปเดต [.mcp.json](../.mcp.json), [mcp.json](../mcp.json), [mcp_config.json](../mcp_config.json) ให้ชี้ไปที่ `npx -y tracefolio-mcp`
- **Rollback Plan:** หากพบ bug ร้ายแรงหลังปล่อย release สามารถออก patch revert manifest กลับ `uvx` หรือให้ผู้ใช้สลับไปใช้ Python engine ได้ทันที เนื่องจากข้อมูลใน `~/.tracefolio/` ยังเข้ากันได้ 100%

#### Phase 4: Python Deprecation & `.mcpb` Packaging
- คง Python codebase ไว้เป็น maintenance fallback เป็นเวลา 1–2 minor releases หลัง Phase 3 เสถียร
- ลบ Hybrid Python proxy layer ออกเพื่อลดความซับซ้อน
- (Optional) เพิ่มแพ็กเกจ `.mcpb` (`"type": "node"`) เพื่อรองรับการติดตั้ง 1-click บน Claude Desktop โดยไม่ต้องใช้แม้แต่ `npx`

---

## 5. แผนย้ายระบบราย Module (Per-Module Hybrid Blueprint & Compatibility How-To)

เพื่อรักษาความเสถียรของ Evidence และ Works เดิมที่เคย Verify (`user_reviewed`) ลำดับการย้ายแบ่งเป็น **5 Tiers**:

| Tier | Modules (Python เดิม) | ลักษณะการย้าย & เกราะป้องกัน Verified Evidence |
| :---: | :--- | :--- |
| **Tier 0** | `contracts/*`, `errors.py`, `privacy.py`, `sources/base.py`, `workspace.py` (read), `state.py` | **Parity Kernel:** ต้องผ่าน byte-level Golden Fixture Parity (`canonicalJson`, `pythonDefaultJsonDumps`, `BigInt` `st_mtime_ns`, regex redaction, `mkdir` atomic lock) |
| **Tier 1** | `portfolio.py`, `status.py` (saved mode), `workspace.py` (`list`), `resume.py` (`get_profile`, `check_layout`) | **Read-Only Cutover:** ไม่เขียนไฟล์ใด ๆ ใน `~/.tracefolio/`, เปิด `TRACEFOLIO_SHADOW_VERIFY=1` เทียบผลกับ Python แบบเรียลไทม์ |
| **Tier 2** | `auth/github_oauth.py`, `sources/github_api.py` (`list_repos`), `workspace.py` (writes), `resume.py` (`save_profile`) | **Config & Auth Write:** ย้าย `github_auth_*` ทั้ง 3 tools พร้อมกัน (แชร์ `_PENDING_FLOWS`), ใช้ OS Keyring adapter + In-Memory Session Cache |
| **Tier 3** | `editing.py`, `investigation.py` + `semantic.py` + `proposals.py`, `authorship.py` | **Verified Work Mutation:** ย้าย `investigation_packet(create)` คู่ `proposal_apply` เสมอ, บังคับ Round-Trip Test (TS write → Python read) เพื่อการันตี rollback |
| **Tier 4** | `collection.py`, `sources/{local_git,local_directory,github_api,notebooks,pdfs,changes}.py`, `resume.py` (`render`) | **Collectors & Decoupled Resume:** คง `resume_render(action="render")` เป็น optional external runner (`rendercv` / Typst) เพื่อไม่ให้บวม Core Bundle |

---

### 5.1 คู่มือการ Migrate ราย Module (How-To เพื่อให้ Compatible 100% กับ Python Version)

#### Tier 0 — Foundation & Parity Kernel

1. **`src/tracefolio/contracts/*.py` + `errors.py` → `src/contracts/*.ts` + `src/errors.ts`**
   - **How-To (Compatibility):**
     - แปลง Pydantic `StrictModel` (`extra="forbid"`) เป็น Zod `.strict()` ทุก schema และรักษา default values ให้ครบทุก field (เช่น `schema_version: "1.0.0"`, `language: "en"`, `cells: []`, `redactions: []`, `normalization: null`) เพราะ Pydantic `model_dump(mode="json")` รวม field ค่า default ลง JSON ก่อนคำนวณ hash
     - รักษา format เวลา UTC (`Utc`) ให้ลงท้ายด้วย `Z` เสมอ (`YYYY-MM-DDTHH:MM:SS.ffffffZ` สำหรับ `utcNow()`, ระดับวินาทีสำหรับ `toUtc()`)
     - คง `TracefolioError(code, safeMessage, exitCode)` ให้ชื่อ error code (`evidence_integrity`, `privacy_policy_changed`, `stale_proposal`, `project_locked`, `keyring_unavailable` ฯลฯ) และ `exitCode` ตรงกับของเดิม 100% เพื่อไม่ให้ `skills/*.md` ตีความผิด
   - **Verify:** รัน validate JSON fixture ทุกไฟล์จาก `tests/` ของ Python ทั้งเคส valid และ invalid

2. **`src/tracefolio/sources/base.py` (`canonical`, `digest`, `evidence_storage_dict`) → `src/canonical.ts`**
   - **How-To (Compatibility):**
     - เขียน `canonicalJson(value)` เองแทน `JSON.stringify()`: เรียง key แบบ recursive ด้วย **Unicode code-point comparison** (`codePointAt`, ไม่ใช้ `Array.sort()` ที่เรียงแบบ UTF-16), ไม่ escape non-ASCII (`ensure_ascii=False`), ใช้ separator `","` และ `":"` ไม่มีช่องว่าง, และ serialize `BigInt` เป็นตัวเลขดิบไม่ใส่เครื่องหมายคำพูด
     - เขียน `pythonDefaultJsonDumps(value)` แยกไว้เฉพาะสำหรับสูตรที่ใช้ `json.dumps()` ค่าเริ่มต้นของ Python (`separators=(", ", ": ")` และ `ensure_ascii=True` ที่แปลงอักขระ `>= 0x80` เป็น `\uXXXX`)
     - ใน `evidenceStorageDict()`: ตัด `supersedes_evidence_id` ออกเมื่อเป็น `null` เพื่อให้ hash ตรงกับ pre-v0.2.3 records และใน `readEvidence()` รองรับ `_LEGACY_EVIDENCE_OMITTABLE_DEFAULTS = { supersedes_evidence_id: null, evidence_type: "code" }`
   - **Verify:** Test A2 & B1 — Python เขียน legacy + Unicode evidence → TS อ่าน/re-hash ผ่าน และ TS เขียน → Python `read_evidence()` ผ่าน

3. **`src/tracefolio/privacy.py` → `src/privacy.ts`**
   - **How-To (Compatibility):**
     - แปลง inline regex flags ของ Python (`(?im)`, `(?i)`) เป็น JS RegExp flags (`/gim`, `/gi`) ครบทั้ง 8 patterns (`credential`, `url`, `email`, `absolute_path` Windows/POSIX/UNC, `private_ip`) และเรียง literal redactions ตามความยาวจากมากไปน้อยก่อนแทนที่ด้วย `[PRIVATE_VALUE]` (ใช้ callback `() => "[PRIVATE_VALUE]"` เพื่อกันอักขระพิเศษ `$` ของ JS `String.replace`)
     - คืน `redactions` แบบ unique + เรียงตาม Unicode code-point
     - พอร์ต `safe_relative()`, `mandatory_allowed()`, `_match()` (รวมการขยาย `**/` และ `/**/` แบบ `fnmatchcase`), `resolve_allowed_path()` (ตรวจ symlink escape ด้วย `fs.lstatSync` + `fs.realpathSync`), และ `secure_private_root()` (`chmod 0o700` บน POSIX, สร้างตรงบน Windows)
   - **Verify:** Test A6 — เทียบ `(text, redactions)` กับ Python `sanitize_text()` ครบทุก pattern + ภาษาไทย/Unicode ต้องตรงทุกตัวอักษร

4. **`src/tracefolio/workspace.py` (Read & Config Resolution) → `src/workspace.ts` + `src/fingerprints.ts`**
   - **How-To (Compatibility):**
     - คำนวณ `policy.epoch` ด้วย `"redaction-v2-" + sha256(pythonDefaultJsonDumps(sortedExtraRedactions))` **ห้ามใช้ `JSON.stringify()` ตรง ๆ** มิฉะนั้นจะพังด้วย `privacy_policy_changed` เมื่อมี `redact_values` ≥ 2 ค่าหรือมีอักขระภาษาไทย (R2)
     - normalize `root_path` ด้วย `fs.realpathSync.native()` ให้ได้รูป path ตรงกับ `Path.resolve()` ของ Python (บน Windows ต้องคง drive letter case และ backslash ให้ตรงกัน) เพราะค่า `locator` ถูกนำไปคำนวณ `source_fingerprint`
     - คง logic `source_fingerprint()` และ `project_fingerprint()` รวมถึงการตัด `collection_mode == "commits"` (เมื่อ `include_default_mode=False`) และตัด `measurement_paths` เมื่อว่าง
   - **Verify:** Test A1 & A3 — `policy.epoch`, `source_fingerprint`, และ `project_fingerprint` ตรงกับ Python 100%

5. **`src/tracefolio/state.py` → `src/state.ts`**
   - **How-To (Compatibility):**
     - **Lossless 64-bit Integer Parsing (R10):** ใช้ `Node >= 22 LTS` อ่านไฟล์ JSON ด้วย `JSON.parse(text, reviver)` ที่ตรวจ `context.source` เพื่อเก็บจำนวนเต็มเกิน `Number.MAX_SAFE_INTEGER` (เช่น `cursor.file_stats` `st_mtime_ns` 19 หลัก) เป็น `BigInt` และเขียนกลับด้วย `canonicalJson()` ไม่ให้ถูกปัดเศษ
     - **Atomic Write:** เขียนไฟล์ชั่วคราวด้วย `fs.openSync(tmp, "wx", 0o600)` → `writeSync` (`canonicalJson + "\n"`) → `fsyncSync` → `closeSync` → `fs.renameSync(tmp, target)`
     - **Shared Directory Lock:** ใช้ `fs.mkdirSync(lockPath)` (ห้ามใส่ `{ recursive: true }`) และตรวจ `EEXIST` → โยน `TracefolioError("project_locked", ..., 3)` เพื่อให้ล็อกร่วมกับ Python ได้จริง
   - **Verify:** Test A5, B3, B4 — `st_mtime_ns` 19 หลักไม่เพี้ยนหลัง round-trip และ shared lock ชนกันได้ทั้ง 2 ทิศทาง

---

#### Tier 1 — Read-Only Inspection & Layout Tools

6. **`src/tracefolio/portfolio.py` → `src/portfolio.ts`**
   - **How-To (Compatibility):**
     - อ่าน `CURRENT` เพียงครั้งเดียวต่อโปรเจกต์แล้วส่ง `ledger` เดียวกันเข้า `store.current()` และ `effectiveWorks()` เพื่อกัน race condition ระหว่าง revision
     - ตรวจ `validProjectFingerprints(config, route).has(ledger.route_fingerprint)` ให้ตรงกับ Python เป๊ะ เพื่อไม่ให้ผลงานสถานะ `user_reviewed` ถูก downgrade เป็น `unreviewed` (`route_changed`)
     - รักษาโครงสร้าง projection ของ `brief_portfolio()` (ตัด historical provenance ออก, คง `skills` ที่ sorted, `metrics` array, `review_status`, `analysis_status`)
   - **Verify:** Test A4 + Shadow Diff (`TRACEFOLIO_SHADOW_VERIFY=1`) เทียบ JSON output ของ `portfolio_summarize(view="brief"|"full")` กับ Python ต้อง diff = 0

7. **`src/tracefolio/status.py` → `src/status.ts`**
   - **How-To (Compatibility):**
     - ย้ายโหมด `check_updates=False` ก่อน โดยคงลำดับ priority ของ `decisions` (`blocked/collection_required` → `analyze/pending_evidence` → `blocked/source_incomplete` หรือ `analyze/review_required` → `missing/no_generation` → `missing/configured_work_missing` → `blocked/explicit_review_required` → `reuse`) และนิยาม `source_is_settled()` (`PERMANENT_CONTENT_ERRORS`) ให้ตรงกัน 100%
     - ในช่วง Hybrid Phase 1–2 หากถูกเรียกด้วย `check_updates=True` ให้ Router proxy ไป Python Sidecar จนกว่า Tier 4 Collectors จะย้ายเสร็จ
   - **Verify:** Shadow Diff บนโปรเจกต์ทั้งสถานะ `reuse`, `analyze`, `missing`, และ `blocked`

8. **`src/tracefolio/resume.py` (`get_profile`, `check_layout`) → `src/resume.ts` + `src/png_layout.ts`**
   - **How-To (Compatibility):**
     - `get_profile`: อ่าน `~/.tracefolio/profile.yaml` ด้วย `yaml` pure-JS พร้อม symlink guard (`reject_links`)
     - `check_layout`: พอร์ต `_decode_png_stdlib` มาใช้ `node:zlib` (`inflateSync`) + unfiltering (None/Sub/Up/Average/Paeth) + grayscale luminance formula `(77*r + 150*g + 29*b) >> 8` + threshold `245` และเกณฑ์ margin/ratio เดียวกับ Python (`min_margin_in=0.32`, `max_top_margin_in=0.50`, `max_bottom_to_top_ratio=1.45`, `max_vertical_delta_in=0.22`) — ไม่ต้องใช้ native image library
   - **Verify:** Test A7 — เปรียบเทียบค่าทุก field (`top_px..right_px`, `top_in..right_in`, `bottom_to_top_ratio`, `status`) กับ Python `check_resume_layout()` ต้องตรงกัน 100%

---

#### Tier 2 — Auth & Workspace Config Writes

9. **`src/tracefolio/auth/github_oauth.py` → `src/keyring.ts` + `src/github_oauth.ts`**
   - **How-To (Compatibility):**
     - **ย้าย `github_auth_start`, `github_auth_complete`, `github_auth_status` พร้อมกันทั้งชุด** เพราะ `_PENDING_FLOWS` อยู่ใน memory ของ process
     - คงสูตร service name: `tracefolio-github-oauth` หรือ `tracefolio-github-oauth-<sha256(TRACEFOLIO_HOME)[:12]>` และ keys `access_token`, `token_scopes` (serialize scopes ด้วย `pythonDefaultJsonDumps(sortedUniqueScopes)`)
     - **Zero-Native-Addon OS Keyring Adapter (พิสูจน์แล้วบน GitHub Actions 3 OS):**
       - **Windows:** เรียก `powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -Command "& ([ScriptBlock]::Create([Console]::In.ReadToEnd()))"` พร้อม Win32 `Advapi32.dll` (`CredReadW`/`CredWriteW`/`CredDeleteW`) เข้ารหัส **UTF-16LE** และจำลอง compound target `username@service` ของ `WinVaultKeyring` (ส่ง request เป็น Base64 JSON ผ่าน `stdin` เท่านั้น + ทำ **Batch Read** และ **In-Memory Session Cache** ใน MCP server)
       - **macOS:** ใช้ `/usr/bin/security -i` ส่งคำสั่งผ่าน `stdin` ด้วย **single quotes**, ใช้ **delete-before-add** + `-T /usr/bin/security` (เลี่ยง `-U` ACL prompt), ใส่ **fail-fast timeout `4s`** ป้องกันค้างเมื่อเจอ legacy Python-owned Keychain item, และใน `deleteToken()` เรียก `deletePassword()` ตรง ๆ โดยไม่ pre-read
       - **Linux:** ใช้ `secret-tool` (`lookup`/`store` ผ่าน `stdin`/`clear`) ด้วย attribute `service` และ `username` ตรงกับ `SecretStorage` ของ Python
     - คงลำดับ `GITHUB_TOKEN` → `GH_TOKEN` → OS Keyring และห้ามคืน raw token ออกทาง MCP response/log/error เด็ดขาด
   - **Verify:** Test K1–K7 บน GitHub Actions 3-OS Matrix (`ubuntu-latest`, `macos-latest`, `windows-latest`)

10. **`src/tracefolio/workspace.py` (Write paths) + `resume.py` (`save_profile`) → `src/workspace.ts` + `src/resume.ts`**
    - **How-To (Compatibility):**
      - ใช้ directory lock `~/.tracefolio/.workspace.lock` และ atomic write (`tmp` + `fsync` + `rename`) เหมือน Python
      - ตรวจ path guards ให้ครบ: absolute path, ห้ามเป็น drive root/home root, ห้าม overlap กับ `~/.tracefolio/`, ตรวจ symlink/junction escape, และรองรับ `reset_state_on_policy_change=True` (archive `state/` เป็น `state-archived-<12hex>`)
      - `save_profile`: รองรับทั้ง YAML string และ object, validate ว่าเป็น mapping, เขียนแบบ atomic mode `0600`
    - **Verify:** TS รัน `source_connect_github` / `source_connect_directory` / `source_manage` → Python `Workspace.open().resolve_config()` อ่านต่อได้โดยไม่ error และได้ `policy.epoch` + `route_fingerprint` ตรงกัน

---

#### Tier 3 — Verified Evidence & Work Mutation Engine

11. **`src/tracefolio/editing.py` → `src/editing.ts`**
    - **How-To (Compatibility):**
      - ทุก mutation (`add_evidence`, `update_evidence`, `retract_evidence`, `amend_work`, `review_work`, `reopen_work`, `remove_work`) ต้องถือ `store.lock(project_id)`, สร้าง **Generation ใหม่ (`gen-<uuid>`, `record_revision + 1`) โดยห้ามแก้ไฟล์ใน Generation เดิม**, และบันทึก `edit_history`
      - ตรวจ invariants ให้ครบ: ห้าม reference retracted/foreign evidence, `Claim.metric` ต้องอ้างอย่างน้อย 1 `measurement` หรือ `user_note` evidence, `update_evidence` ใช้ได้เฉพาะ `origin == "user_note"`, และ `retract_evidence` ต้องลบ dangling refs + downgrade `review_status` ของงานที่กระทบเป็น `unreviewed`
    - **Verify:** Test B1 & B2 (Round-Trip: Python สร้าง Gen 1 `user_reviewed` → TS `add_evidence` + `amend_work` สร้าง Gen 2 → Python `read_state()` + `current()` + `summarize_portfolio()` อ่านผ่าน 100% และ Gen 1 ยังอยู่ครบ)

12. **`src/tracefolio/investigation.py` + `semantic.py` + `proposals.py` → `src/investigation.ts` + `src/semantic.ts` + `src/proposals.ts`**
    - **How-To (Compatibility):**
      - **ย้ายคู่กันใน Wave เดียวเสมอ** เพราะ `proposal_apply` ตรวจสอบ `packet_digest` (`digest(packet without packet_id/packet_digest)`), `packet_id == "packet-" + packet_digest[:24]`, และ `proposal_digest` ที่สร้างจาก `investigation_packet(create)`
      - รักษา alias mapping (`e1..eN` สำหรับ evidence ใน packet, `p1..pM` สำหรับ prior refs) และ `analyzed_evidence_ids == ["*"]` wildcard resolution
      - บังคับให้ LLM proposal ทุกชิ้นที่ publish ผ่าน `proposal_apply` มี `review_status = "unreviewed"` เสมอ และ sanitize/reject strings ที่มี secret (`unsafe_proposal_content`)
      - สำหรับ `semantic.py`: พอร์ต regex extractor ของทุกภาษา (Go, TS/JS, Java, Proto, SQL, YAML, Markdown) และใช้ `_PY_FALLBACK` regex สำหรับไฟล์ `.py` (แทน `ast.parse` ของ Python — ไม่กระทบ historical evidence เพราะ `semantic_map` อยู่เฉพาะใน packet ชั่วคราว)
    - **Verify:** TS สร้าง packet → apply proposal สร้าง Gen ใหม่ → Python `StateStore.read_packet()`, `read_state()`, และ `current()` ผ่าน validation 100%

13. **`src/tracefolio/authorship.py` → `src/authorship.ts`**
    - **How-To (Compatibility):**
      - เป็นโมดูล Read-Only ที่ใหญ่ที่สุด (1,670 บรรทัด) — พอร์ต regex AI-assistant trailers (`_COAUTHOR_RE`, `_AI_EMAIL_PATTERNS`, `_AI_NAME_PATTERNS`), `_LOW_SIGNAL_BASENAMES`, `component_key()`, `classify_commit_attribution()`, และ two-layer component + work/claim audit rules ให้ตรงตามสเปกเดิม
      - เก็บไว้หลัง Python Sidecar ใน Wave 2A–2B จนกว่า Golden Fixture Parity Test บน solo repo, team repo, AI-assisted commits, และ merge commits จะได้ `AuthorshipAuditReport` JSON ตรงกับ Python 100%
    - **Verify:** รันเทียบ `portfolio_summarize(include_authorship_audit=True)` ระหว่าง Python vs TS บนชุด synthetic repos ใน `tests/test_authorship.py`

---

#### Tier 4 — Evidence Collectors & Decoupled Resume Renderer

14. **`src/tracefolio/collection.py` + `sources/changes.py` → `src/collection.ts` + `src/sources/changes.ts`**
    - **How-To (Compatibility):**
      - รักษา `source_fingerprint()`, `project_fingerprint()`, `fast_path_hit`, `source_is_settled()`, และ `_meaningful(state)` (ตัด `cursor.observed_at` ออกตอนเทียบว่า state เปลี่ยนจริงหรือไม่)
      - ใน `changes.ts`: สร้าง unified diff ให้ตรงกับ Python `difflib.unified_diff(..., fromfile="before", tofile="after", n=1)` (context 1 บรรทัด, header `--- before\n+++ after\n`), คงรูปแบบ payload `"{message}\nchange: {detail}\n"` และ `"intermediate change; net diff at {last.sha}"`, และแยก group ของ `.ipynb` ตาม `(path, sha)` เพื่อให้ cell provenance ตรงเดิม
    - **Verify:** Collect repo สังเคราะห์เดียวกันด้วย Python และ TS → `evidence_id`, `cursor`, และ `coverage` ต้องตรงกัน

15. **`src/tracefolio/sources/local_git.py` → `src/sources/local_git.ts`**
    - **How-To (Compatibility):**
      - เรียก `git` CLI ด้วย `execFileSync("git", ["--no-pager", "-c", "core.fsmonitor=false", "-c", "log.showSignature=false", "-c", "diff.external=", "-c", "core.quotepath=false", "-C", locator, ...args])` และล้าง env `GIT_*` ทั้งหมดแล้วตั้ง `GIT_CONFIG_NOSYSTEM=1`, `GIT_CONFIG_GLOBAL=/dev/null` (หรือ `NUL` บน Windows), `GIT_TERMINAL_PROMPT=0`
      - ตรวจ symlink blob (`120000` จาก `ls-tree`) → โยน `symlink_not_followed` และตรวจ repo root (`rev-parse --show-toplevel`) ให้ตรงเดิม
    - **Verify:** รัน test suite เทียบกับ `tests/test_local_sources.py` (ทั้ง `commits` mode, `snapshot` mode, merge commits, และ rename handling)

16. **`src/tracefolio/sources/local_directory.py` → `src/sources/local_directory.ts`**
    - **How-To (Compatibility):**
      - **R10 Critical:** อ่าน mtime ด้วย `fs.statSync(target, { bigint: true }).mtimeNs` (`BigInt`) และเก็บ `[mtimeNs, BigInt(size)]` ใน `cursor.file_stats` เพื่อให้เทียบกับค่าเดิมของ Python ได้ตรงทุกหลัก และคง `_RACY_MARGIN_NS = 2_000_000_000n`
      - เดินโฟลเดอร์แบบไม่ตาม symlink/junction (`fs.lstatSync().isSymbolicLink()` + ตรวจ Windows reparse point / `realpathSync`) และเรียง path ด้วย Unicode code-point order
    - **Verify:** Python collect โฟลเดอร์ → TS `portfolio_status(check_updates=True)` ต้องได้ `"status": "unchanged"` (0 false changes) และเมื่อแก้ 1 ไฟล์ต้อง detect ได้ตรงไฟล์นั้นไฟล์เดียว

17. **`src/tracefolio/sources/github_api.py` → `src/sources/github_api.ts`**
    - **How-To (Compatibility):**
      - ใช้ Node built-in `fetch` พร้อม headers `Accept: application/vnd.github+json`, `X-GitHub-Api-Version: 2022-11-28`, `Authorization: Bearer <token>` (จาก Keyring session cache / env)
      - รักษา public-first guard (`github_not_public` เมื่อ `visibility != "private"` และ repo เป็น private), response byte budget `16 MiB`, rate-limit detection (`429` หรือ `403` + `x-ratelimit-remaining == "0"` พร้อม `retry_after`), และ missing-patch reconstruction
    - **Verify:** พอร์ตเคส mocked transport ทั้งหมดจาก `tests/test_github_source.py`

18. **`src/tracefolio/sources/notebooks.py` + `sources/pdfs.py` → `src/sources/notebooks.ts` + `src/sources/pdfs.ts`**
    - **How-To (Compatibility):**
      - `notebooks.ts`: Pure JSON parsing, เลือกเฉพาะ `cell_type` ใน `{"code", "markdown"}`, เข้ารหัส `sha256` ของ `source` ต่อ cell, format `# notebook-source-v1 cell {index} ({kind})\n{source}\n`, และคง `filter_changed_cells()` — ตรงกับ Python 100%
      - `pdfs.ts`: ใช้ pure-JS extractor (`unpdf` / workerless `pdfjs-dist`), format `# pdf-text-v1 page {idx}\n{extracted}\n`, truncation marker `\n# [pdf-text-v1 truncated to byte budget]\n`, และ error codes (`pdf_encrypted`, `invalid_pdf`, `pdf_no_extractable_text`) — **กฎป้องกัน R5 Drift:** ห้าม re-collect source ที่ settled แล้วใน `cursor` เพื่อไม่ให้ PDF เดิมถูกออก `evidence_id` ซ้ำ
    - **Verify:** พอร์ตเคสจาก `tests/test_measurement_and_pdf.py` (ตรวจ notebook digest ตรง 100% และ PDF encrypted/empty/truncated คืน error code เดิมครบ)

19. **`src/tracefolio/resume.py` (`render_resume`) → Decoupled Optional External Runner**
    - **How-To (Compatibility):**
      - ไม่มัดรวม `rendercv[full]` ลงใน Core TS Bundle (เพื่อคงขนาด bundle เล็กและไม่ต้องลง Python/`uv` สำหรับ Core 13 Tools)
      - Validate RenderCV YAML (`cv` top-level key, `design.page.size == page_size`, `audit_design_spacing()` hard ceilings), เขียน `~/.tracefolio/resumes/Resume-<slug>/resume.yaml`, ลบไฟล์ `.png/.pdf/.typ` เก่า, แล้วเรียก external runner (`rendercv render ...` หากติดตั้งไว้ หรือเสนอคำสั่งติดตั้ง / รองรับ Typst standalone binary ในระยะถัดไป) จากนั้นเรียก `png_layout.ts` ตรวจ 1-page symmetry
    - **Verify:** รันเคสจาก `tests/test_resume_layout_checker.py` ด้วย mock runner + verify spacing audit warnings ตรงกับ Python 100%

---

## 6. ผลการทดสอบ PoC (Worktree `poc/ts-parity` — Local Windows)

สร้าง isolated worktree `.worktrees/poc-ts-parity` (ไม่แตะ branch `main` และไม่แตะ `~/.tracefolio/` จริง; Python baseline `229 passed`) และทดสอบ **Single-File `esbuild` Bundle (`ts-poc/dist/poc-cli.mjs`, ขนาด 65.8 KB, `0` native `.node` addons)** ครบ **18 เคส — ผ่าน 18 / 18 (100%)**:

| ชุดทดสอบ | เคสที่ผ่าน | ผลลัพธ์สำคัญที่พิสูจน์แล้ว |
| :--- | :---: | :--- |
| **Test A (Backward Compat: Python → TS)** | **7/7 PASS** (`A1–A7`) | `policy.json` epoch (multi-redact + ภาษาไทย), Legacy + Unicode evidence SHA-256, `route_fingerprint`, คงสถานะ `user_reviewed` ไม่เกิด `route_changed`, 64-bit `st_mtime_ns` (`1735448400123456789` exact), Privacy Regex 8/8, Pure-Node `node:zlib` PNG layout ตรงทุก pixel |
| **Test B (Forward / Rollback: TS → Python)** | **4/4 PASS** (`B1–B4`) | Python อ่าน `ev-*` ที่ TS สร้างผ่าน 100%, Generation 1 คงอยู่หลัง TS ทำ Round 2+ `amend_work` (rev=2), 64-bit `st_mtime_ns` ไม่เพี้ยนหลัง TS save `state.json`, Shared `mkdir` lock ชนกันได้ทั้ง 2 ทิศทาง |
| **Test K (OS Keyring & OAuth Interop — R3)** | **7/7 PASS** (`K1–K7`) | Python `WinVaultKeyring` (compound target `access_token@<service>` + UTF-16LE) ↔ TS อ่าน/เขียน/ลบข้ามภาษาได้ 100%, Zero-leak (ส่งผ่าน `stdin` เท่านั้น), Mock Device Flow sync `workspace.json` ข้ามภาษาผ่าน 100%, macOS/Linux stdin adapter contracts ผ่าน 6/6 |

**ตัวชี้วัดประสิทธิภาพจากการวัดจริง (Windows, Node v24.19.0 vs Python 3.12.3):**
- **ขนาด Single-File Bundle (`dist/poc-cli.mjs`):** **65.8 KB** (`67,383 bytes`), build time **~30 ms**, `0` runtime dependencies
- **Cold Startup Latency (avg 5 runs):** TS **114.6–153.3 ms** vs Python import **3,197–3,747 ms** (**TS เร็วกว่า ~25–28 เท่า** ยังไม่รวม `uvx`)
- **Windows Keyring Latency (`keyring-get` avg 5 runs):** **2,406.8 ms** (เนื่องจากเรียก PowerShell `Add-Type` 2 รอบต่อ 1 คำสั่ง) → **ข้อกำหนด Production Phase 2:** ทำ **Batch Read** ใน 1 PowerShell call + **In-Memory Session Cache** ใน long-lived MCP Server (ลด latency รอบถัดไปเหลือ `< 0.1 ms`)

### 6.1 ผลการยืนยัน Cross-OS CI Matrix บน GitHub Actions จริง (ผ่านครบทั้ง 3 OS — 54/54 Assertions)

รันยืนยันบนเครื่อง OS จริงผ่าน `.github/workflows/ts-poc-matrix.yml` บน branch `poc/ts-parity` (commit `f7a9f58`, Bundle ขนาด **66.4 KB / 68,005 bytes**, `0` native `.node` addons):
- **TypeScript PoC Cross-OS Parity & Keyring Matrix:** Run `52463912080` — **SUCCESS** (`https://github.com/PhoengZ/Tracefolio/actions/runs/52463912080`)
- **Synthetic verification (`ci.yml` เดิม):** Run `52463912103` — **SUCCESS** (`https://github.com/PhoengZ/Tracefolio/actions/runs/52463912103` — `ruff check .` + `pytest` ผ่าน 100% ไม่มี regression)

| OS Runner (GitHub Actions) | เวลารัน Job | Test A & B (Parity) | Test K1–K7 (Real OS Keyring) | TS Startup vs Python | Keyring Read Avg |
| :--- | :---: | :---: | :---: | :---: | :---: |
| **`ubuntu-latest`** (Linux `secret-tool` + `gnome-keyring`) | 32s | **11/11 PASS** | **7/7 PASS** (Bidirectional Py ↔ TS 100%) | **26.0 ms** vs 668.0 ms (**25.7x**) | **45.3 ms** |
| **`macos-latest`** (macOS `/usr/bin/security -i`) | 37s | **11/11 PASS** | **7/7 PASS** (ACL fail-fast `4.05s` + full `security -i` write/update/delete/sync) | **52.0 ms** vs 865.1 ms (**16.6x**) | **92.3 ms** |
| **`windows-latest`** (Windows `WinVaultKeyring` + Advapi32 stdin) | 1m 5s | **11/11 PASS** | **7/7 PASS** (Bidirectional Py ↔ TS 100%) | **46.5 ms** vs 715.1 ms (**15.4x**) | **629.4 ms** |

**ข้อค้นพบสำคัญบน macOS จริง (จับได้จาก CI และแก้ไขผ่านแล้ว):**
1. **Per-Binary Keychain ACL:** macOS Keychain ผูกสิทธิ์อ่านไว้กับ binary ที่สร้าง item (`python3` vs `/usr/bin/security`) ทำให้ `/usr/bin/security` อ่าน item ของ Python เงียบ ๆ ไม่ได้ใน headless session — **แนวทาง Production:** ใส่ fail-fast timeout (`4s`) เพื่อไม่ให้ MCP server ค้าง หากอ่าน legacy Python item ไม่ได้จะคืน `authenticated: false` ให้ผู้ใช้รัน `/tracefolio:setup` ใหม่ 1 ครั้ง (15 วินาที, ไม่เสียข้อมูลงาน/evidence ใด ๆ)
2. **Delete-Before-Add + Single-Quoted `security -i`:** การใช้ `add-generic-password -U` เพื่อทับ item เดิมและการ escape `\"` ใน JSON `token_scopes` ชน ACL/quoting บน macOS — แก้ด้วย **ลบก่อนเพิ่ม (`delete-generic-password` → `add-generic-password -T /usr/bin/security`)** และใช้ single quotes ผ่าน `stdin` ทำให้ write/update/read/delete ผ่าน 100% ใน **92.3 ms**
3. **Delete โดยไม่ Pre-Read:** `deleteToken()` ควรเรียก `deletePassword()` ตรง ๆ โดยไม่เรียก `getPassword()` ก่อน เพื่อเลี่ยง ACL prompt และลดเวลา logout ลงครึ่งหนึ่ง

---

## 7. สรุปข้อเสนอแนะก่อนเริ่มลงมือ

1. **กำหนด Minimum Runtime เป็น `Node >= 22 LTS`** — เพื่อใช้ native `JSON.parse` `context.source` + `BigInt` สำหรับแก้ **R10** โดยไม่ต้องเพิ่ม dependency
2. **ใช้ Batch Read + In-Memory Session Cache สำหรับ Windows Keyring (R3)** — เพื่อคงความเป็น Pure-JS Single-File Bundle (`0` native addons) พร้อมคง UX เร็วระดับ millisecond ระหว่าง session
3. **ยึดหลัก Decoupled Resume Renderer (R6)** — ทำให้ผู้ใช้ 100% ใช้งาน Core 13 Tools + `get_profile` / `save_profile` / `check_layout` ได้ทันทีแบบไม่ต้องลง `uv`/Python ส่วนการ render PDF ด้วย RenderCV ค่อยเรียกเฉพาะตอนจำเป็น หรือเปลี่ยนเป็น Typst binary ในระยะถัดไป
