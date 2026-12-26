// Compatibility entrypoint loading all modular UI regression suites under tests/ui/.
// For parallel execution across CPU cores, run: node --test tests/ui/*.test.cjs
require("./ui/01-project-and-git-core.test.cjs");
require("./ui/02-tree-and-picker.test.cjs");
require("./ui/03-serial-and-build.test.cjs");
require("./ui/04-terminal-and-focus.test.cjs");
require("./ui/05-search-and-preview.test.cjs");
require("./ui/06-restore-and-paging.test.cjs");
require("./ui/07-history-and-navigation.test.cjs");
require("./ui/08-docking-and-git-v04.test.cjs");
