const path = require('node:path');
const { tests } = require('@iobroker/testing');

// Prüft package.json und io-package.json nach den ioBroker-Regeln
tests.packageFiles(path.join(__dirname, '..'));
