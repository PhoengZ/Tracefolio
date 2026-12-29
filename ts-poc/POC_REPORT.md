# Tracefolio TypeScript Migration PoC Report (Test A & Test B)

- **วันที่ทดสอบ:** 2026-12-29
- **Worktree / Branch:** `.worktrees/poc-ts-parity` (`poc/ts-parity`, แยกจาก `main` @ `d98d6cf`)
- **สภาพแวดล้อมทดสอบ:** Windows, Node.js `v24.19.0`, npm `11.17.0`, Python `3.12.3`
- **Python Baseline Tests ใน Worktree:** `229 passed in 125.60s` (0 failures)
- **สถานะไฟล์โค้ด Python เดิม:** ไม่มีการแก้ไขใด ๆ ใน `src/tracefolio/` และ `tests/` (ใช้เป็น Reference Oracle 100%)
- **การแยกข้อมูลทดสอบ:** ใช้ synthetic `TRACEFOLIO_HOME` ชั่วคราวภายใน `ts-poc/.poc-sandbox` (ถูกลบหลังจบการทดสอบ — ไม่แตะ `~/.tracefolio/` จริงของเครื่อง)

---

## 1. สรุปผลการทดสอบ (11/11 PASSED)

### Test A: Backward Compatibility (Python เขียน → TS Single-File Bundle อ่านและ Verify)

| Test ID | หัวข้อที่ทดสอบ (Risk ID) | ผลลัพธ์ | หลักฐานที่สังเกตได้จริง |
| :---: | :--- | :---: | :--- |
| **A1** | `policy.json` Epoch Parity (**R2**: `redact_values` หลายค่า + ภาษาไทย `"โครงการลับไทย"`) | **PASS** | `py == ts` (`redaction-v2-51b08ccb00083...`) ตรงกันทุก byte |
| **A2** | Evidence SHA-256 Digest Parity (**R1**: Legacy pre-v0.2.3 + Unicode emoji + Measurement) | **PASS** | TS อ่านและ re-hash ครบ 3/3 ไฟล์ตรงกัน 100% ไม่เกิด `evidence_integrity` |
| **A3** | Source & Project Fingerprint Parity (**R4**) | **PASS** | `proj_fp match=True`, `src_fp match=True` ตรงกับ `ledger.route_fingerprint` |
| **A4** | Verified Work Preservation (**R4**) | **PASS** | `status="ready"`, `review_status="user_reviewed"`, `errors=[]` (ไม่เกิด `route_changed`) |
| **A5** | 64-bit `st_mtime_ns` BigInt Precision (**R10**) | **PASS** | อ่านค่า 19 หลัก `1735448400123456789` และ `1735448400987654321` ตรงทุกหลักไม่ถูกปัดเศษ |
| **A6** | Privacy Redaction Regex Parity (**R8**: 8 edge cases) | **PASS** | 8/8 เคส (tokens, passwords, URLs, emails, Win/UNC/POSIX paths, private IPs, Thai/ASCII literals) ได้ `(text, redactions)` เหมือน Python 100% |
| **A7** | Pure-Node PNG Layout Checker Parity (**R6**: `node:zlib`) | **PASS** | `status="PASS"`, `top_in=0.4`, `bottom_in=0.44`, `diffs={}` ตรงกับ Python ทุกตัวเลข |

### Test B: Forward / Rollback Safety (TS Single-File Bundle เขียน → Python เดิมอ่านกลับ)

| Test ID | หัวข้อที่ทดสอบ | ผลลัพธ์ | หลักฐานที่สังเกตได้จริง |
| :---: | :--- | :---: | :--- |
| **B1** | TS `add_evidence` → Python `StateStore.read_evidence()` | **PASS** | Python verify SHA-256 ของ `ev-6f72b84efc8647a...` ผ่าน 100% และ redact secret/literal ถูกต้อง |
| **B2** | TS `amend_work` (Round 2+) → Python `read_state()` + `current()` + `summarize_portfolio()` | **PASS** | Generation 1 ยังอยู่ครบ (`gen1_preserved=True`), Generation 2 (`rev=2`) อ่านได้สะอาด, `review_status="user_reviewed"`, `status="ready"`, `errors=[]` |
| **B3** | **R10** Round-Trip หลัง TS เขียน `state.json` กลับลงดิสก์ | **PASS** | Python อ่าน `cursor.file_stats["src/app.py"]` กลับมาได้ `1735448400123456789` ตรงทุกหลัก (`exact=True`) |
| **B4** | Shared Atomic Directory Lock (`state/locks/<project_id>`) ทั้ง 2 ทิศทาง | **PASS** | TS ถือ lock → Python โดน `project_locked` (`True`) และ Python ถือ lock → TS โดน `project_locked` (`True`) |

---

## 2. ประสิทธิภาพและขนาด Single-File Bundle (แนวทาง A)

| ตัวชี้วัด | ผลลัพธ์จากการวัดจริง |
| :--- | :--- |
| ขนาดไฟล์ Single-File Bundle (`ts-poc/dist/poc-cli.mjs`) | **45,927 bytes (~44.9 KB)** (Zero runtime dependencies) |
| เวลา Compile/Bundle ด้วย `esbuild` | **32 ms** |
| TypeScript Typecheck (`tsc --noEmit`) | **0 errors** |
| Cold Startup Latency (เฉลี่ย 5 รอบ): TS Single Bundle (`node dist/poc-cli.mjs ping`) | **114.6 ms** |
| Cold Startup Latency (เฉลี่ย 5 รอบ): Python (`python -c "import tracefolio.mcp_server"`) | **3,197.3 ms** (**TS เร็วกว่า ~27.9 เท่า** ยังไม่รวม overhead ของ `uvx`) |

---

## 3. ข้อค้นพบทางเทคนิคที่ได้รับการพิสูจน์แล้วใน PoC

1. **R2 (`policy.json` Epoch) แก้ได้ขาด:** การสร้าง `pythonDefaultJsonDumps()` ที่จำลอง `separators=(", ", ": ")` และ `ensure_ascii=True` (`\uXXXX` สำหรับอักขระไทย/Unicode) ทำให้ hash ตรงกับ Python 100%
2. **R10 (`st_mtime_ns` 64-bit Integer) แก้ได้ขาดบน Node 21+/24:** การใช้ `JSON.parse` reviver `context.source` คู่กับ `BigInt` และ `canonicalJson()` ที่ serialize `BigInt` เป็นตัวเลขตรง ๆ ช่วยให้ TS อ่านและเขียน `state.json` กลับไปหา Python ได้โดยไม่เสียความละเอียดแม้แต่หลักเดียว (**ข้อกำหนดสำคัญ:** ควรตั้ง `engines.node >= 21` หรือ `>= 22` LTS)
3. **Hybrid Shared Locking ใช้งานได้จริงข้ามภาษา:** Atomic `mkdir` lock (`state/locks/<project_id>`) ป้องกัน race condition ระหว่าง Python กับ TS ได้สมบูรณ์ทั้ง 2 ทิศทาง
4. **Pure-Node PNG Layout Check ทำได้โดยไม่ต้องใช้ Native Addon:** พอร์ต `_decode_png_stdlib` มาใช้ `node:zlib` ได้ผลลัพธ์ตรงกับ Python ทุก pixel

---

## 4. ขอบเขตที่ยังไม่รวมใน PoC (ต้องทำใน Phase 2–3)

- **R3 (OS Keyring Interop):** ยังไม่ได้ทดสอบอ่าน Windows Credential Manager (UTF-16LE ของ Python `keyring`) จริงข้ามเครื่อง Win/macOS/Linux
- **R5 (PDF Extractor):** ยังไม่ได้เทียบ `pdfjs-dist`/`unpdf` กับ `pypdf` บนไฟล์ PDF จริง
- **Collectors & Authorship:** `local_git.py`, `github_api.py`, และ `authorship.py` (1,670 บรรทัด) ยังไม่ได้พอร์ตใน PoC นี้

---

## 5. ข้อสรุป (Go / No-Go Verdict)

**ผลสรุป: GO (พร้อมเข้าสู่ Phase 0–1 ของแผน Hybrid Migration)**
PoC ยืนยันแล้วว่าแนวทาง A (TypeScript/Node.js Single-File Bundle) สามารถ **รักษาความเข้ากันได้ 100% กับ Evidence และ Verified Works เดิมของ Python ทั้งขาอ่าน (Test A) และขาเขียนกลับเพื่อ Rollback (Test B)** ได้จริง พร้อมขนาด bundle เล็กมาก (~45 KB) และ startup เร็วกว่า Python ~28 เท่า
