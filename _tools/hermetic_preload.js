#!/usr/bin/env node
'use strict';
// hermetic 预加载（NODE_OPTIONS --require 注入）：条件化 electron mock +
// 无副作用。仅在测试子进程里由 run_hermetic.js 挂载。
require('./hermetic').installElectronMock();
