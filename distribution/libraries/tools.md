# @isntltd/tools

Install with `npm install @isntltd/tools` on Node.js 24 or later. Try the read-only synthetic lookup without a model or database server.

```ts
import { createLocalTools, createSyntheticToolCalls } from '@isntltd/tools';

const result = await createLocalTools().execute(createSyntheticToolCalls().lookup, {
  privacy: { allowLocalProcessing: true, dataClass: 'synthetic' },
});
console.log(result.status);
```

The package also compares bounded PNG images and supports offline OCR through a host adapter. Install Tesseract separately to use the Tesseract adapter. Keep privacy classification and approval in the host. Use `previewToolCall` to bind review to the exact input digest before processing supplied images. See the [tool guide](https://github.com/isnt-ltd/isnt-agent/tree/main/packages/tools).
