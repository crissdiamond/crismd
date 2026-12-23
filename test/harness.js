// Runs the real app, with the two native calls a test can't click through
// (message boxes and the default browser) replaced by a log and preset answers.
const fs = require('fs');
const { dialog, shell } = require('electron');

const log = (entry) => fs.appendFileSync(process.env.CRISMD_TEST_LOG, JSON.stringify(entry) + '\n');
dialog.showMessageBoxSync = (win, options) => {
  log({ ask: options.message });
  return Number(fs.readFileSync(process.env.CRISMD_TEST_ANSWER, 'utf8'));
};
shell.openExternal = async (url) => log({ browser: url });

require('../src/main.js');
