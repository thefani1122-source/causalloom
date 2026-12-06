# Test layout

Run the complete suite with:

```bash
npm test
npm run eval
```

The large engine regression suite is stored in `engine.test.mjs.gz` and rehydrated by `engine.test.mjs` at test startup. The temporary file is written beside the wrapper so its relative imports resolve as in the original suite, then removed after module registration. The gzip payload is the original committed `test/engine.test.mjs` source.
