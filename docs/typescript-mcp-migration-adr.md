# ADR-001: การย้าย Tracefolio MCP Server สู่ TypeScript/Node.js Single-File Bundle (แนวทาง A), การประเมินความเสี่ยง และแผน Hybrid Migration

- **สถานะ (Status):** Accepted (ตัดสินใจเลือกแนวทาง A — อยู่ในขั้นวางแผนและประเมินความเสี่ยงก่อนเริ่ม Implement)
- **วันที่ (Date):** 2026-12-29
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

## 5. สรุปข้อเสนอแนะก่อนเริ่มลงมือ

1. **เริ่มจาก Phase 0 (Golden Parity Harness) ก่อนเขียน TS code ตัวแรกเสมอ** — เพราะความเสี่ยงระดับ Critical ทั้งหมด (R1, R2, R4) อยู่ที่ความตรงกันของ Hash/Canonical JSON ไม่ใช่ความซับซ้อนของ MCP protocol
2. **ยอมรับการ Re-login GitHub 1 ครั้งบน Windows หากจำเป็น (R3)** — อย่าใช้เวลาเกินความจำเป็นไปกับการ reverse-engineer native C++ addon สำหรับ Windows Credential Manager (ซึ่งจะทำให้เสียข้อได้เปรียบเรื่อง single-file pure-JS bundle); ให้ลองอ่านผ่าน PowerShell/Win32 P/Invoke ในกรอบที่ปลอดภัยก่อน หากไม่เสถียรให้ fallback ไปแจ้งผู้ใช้รัน `/tracefolio:setup` ใหม่ซึ่งใช้เวลาเพียง 15 วินาที
3. **ยึดหลัก Decoupled Resume Renderer (R6)** — ทำให้ผู้ใช้ 100% ใช้งาน Portfolio, GitHub OAuth, Evidence Collection, Authorship Audit, และ Layout Check ได้ทันทีแบบไม่ต้องลง `uv`/Python ส่วนการ render PDF ด้วย RenderCV ค่อยเรียกเฉพาะตอนจำเป็น หรือเปลี่ยนเป็น Typst binary ในระยะถัดไป
