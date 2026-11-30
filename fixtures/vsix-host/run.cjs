// Copyright 2026 James Casey
// SPDX-License-Identifier: Apache-2.0
//
// Runs INSIDE VS Code's extension host (test-electron's `extensionTestsPath`). It drives the
// installed candidate extension and writes what it saw to BT_UAT_RESULT for the Playwright
// test to assert. It asserts nothing itself, so every expectation lives in
// tests/editors/vsix.test.ts.
const fs = require('node:fs');
const vscode = require('vscode');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

exports.run = async function run() {
  const out = process.env.BT_UAT_RESULT;
  const id = process.env.BT_UAT_EXTENSION_ID;
  const file = process.env.BT_UAT_FILE;
  const waitMs = Number(process.env.BT_UAT_DIAG_TIMEOUT_MS || 120000);
  const result = { stage: 'init', extensionId: id, extensionFound: false, activated: false, languageId: null, diagnostics: [], error: null };
  const save = () => fs.writeFileSync(out, JSON.stringify(result, null, 2));
  try {
    result.stage = 'start';
    save();
    const ext = vscode.extensions.getExtension(id);
    result.extensionFound = !!ext;
    if (!ext) throw new Error(`extension ${id} is not installed in this VS Code`);
    const doc = await vscode.workspace.openTextDocument(vscode.Uri.file(file));
    await vscode.window.showTextDocument(doc);
    result.languageId = doc.languageId;
    result.stage = 'opened';
    save();
    // Opening a .bt file activates the extension through its activationEvents; activate() is
    // idempotent and surfaces an activation failure as an error rather than a timeout.
    // Bounded: a hung activation is recorded as such (stage + activated:false), not a silent hang.
    result.stage = 'activating';
    save();
    await Promise.race([ext.activate(), sleep(waitMs).then(() => { throw new Error(`activation of ${id} did not finish within ${waitMs}ms`); })]);
    result.activated = ext.isActive;
    result.stage = 'waiting for diagnostics';
    save();
    // Keep the LAST snapshot until an error on the expected line shows up (BT_UAT_WANT_LINE), so
    // an early partial publish (a warning, another line) does not end the wait. The test
    // decides pass or fail from what is recorded.
    const want = process.env.BT_UAT_WANT_LINE === undefined ? null : Number(process.env.BT_UAT_WANT_LINE);
    const deadline = Date.now() + waitMs;
    for (;;) {
      const ds = vscode.languages.getDiagnostics(doc.uri);
      if (ds.length > 0) {
        result.diagnostics = ds.map((d) => ({
          message: d.message,
          severity: d.severity,
          source: d.source ?? null,
          startLine: d.range.start.line,
          startCharacter: d.range.start.character,
        }));
        const hit = result.diagnostics.some((d) => d.severity === vscode.DiagnosticSeverity.Error && (want === null || d.startLine === want));
        if (hit) break;
      }
      if (Date.now() > deadline) break;
      await sleep(500);
    }
  } catch (e) {
    result.error = String((e && e.stack) || e);
  }
  save();
};
