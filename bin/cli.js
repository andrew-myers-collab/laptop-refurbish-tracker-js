#!/usr/bin/env node
'use strict';
// node:sqlite prints an experimental warning on some Node 22 releases. Hide it.
process.removeAllListeners('warning');
const { main } = require('../src/cli');

process.exitCode = main(process.argv.slice(2));
