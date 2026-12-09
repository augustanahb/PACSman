"use strict";

const { contextBridge } = require("electron");
contextBridge.exposeInMainWorld("pacsmanDesktop", Object.freeze({ diskBackedZip: true }));
