const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const ts = require('typescript');
const { installDomTestEnvironment } = require('./helpers/dom-test-environment.cjs');
const { cleanupReactDomTestEnvironment } = require('./helpers/react-dom-teardown.cjs');

const restoreDom = installDomTestEnvironment();
global.IS_REACT_ACT_ENVIRONMENT = true;
const originalFileReaderDescriptor = Object.getOwnPropertyDescriptor(global, 'FileReader');

const { act, cleanup, renderHook, waitFor } = require('@testing-library/react');

const root = path.resolve(__dirname, '..');
const originalResolveFilename = Module._resolveFilename;
const originalLoad = Module._load;

Module._resolveFilename = function resolveFilename(request, parent, isMain, options) {
  if (request.startsWith('@/')) {
    const mapped = path.join(root, 'src', request.slice(2));
    for (const candidate of [mapped, `${mapped}.ts`, `${mapped}.tsx`, path.join(mapped, 'index.ts')]) {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
  }
  return originalResolveFilename.call(this, request, parent, isMain, options);
};

require.extensions['.ts'] = function loadTs(module, filename) {
  const output = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
    compilerOptions: {
      esModuleInterop: true,
      jsx: ts.JsxEmit.ReactJSX,
      module: ts.ModuleKind.CommonJS,
      target: ts.ScriptTarget.ES2022,
    },
    fileName: filename,
  });
  module._compile(output.outputText, filename);
};

const TRANSLATIONS = {
  'input.attachExceedSize': 'exceed:{name}',
  'input.attachUploadFail': 'uploadFail:{name}',
  'input.attachTextWarn': 'textWarn:{name}',
  'input.attachUnsupported': 'unsupported:{name}',
};

function loadUseComposerAttachments() {
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === '@/lib/i18n-context') {
      return { useTranslation: () => ({ t: key => TRANSLATIONS[key] ?? key }) };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    const resolved = require.resolve('../src/hooks/useComposerAttachments.ts');
    delete require.cache[resolved];
    return require('../src/hooks/useComposerAttachments.ts').useComposerAttachments;
  } finally {
    Module._load = originalLoad;
  }
}

function makeFile(name, type, content = 'hello', overrideSize) {
  const file = new File([content], name, { type });
  if (typeof overrideSize === 'number') {
    Object.defineProperty(file, 'size', { configurable: true, value: overrideSize });
  }
  return file;
}

function makeChangeEvent(files) {
  return {
    target: {
      files,
      value: 'C:\\fakepath\\selected',
    },
  };
}

function installMockFileReader(resolveDataUrl = file => `data:${file.type};base64,ZmFrZQ==`) {
  class MockFileReader {
    readAsDataURL(file) {
      queueMicrotask(() => {
        try {
          this.result = resolveDataUrl(file);
          if (typeof this.onload === 'function') this.onload();
        } catch (err) {
          if (typeof this.onerror === 'function') this.onerror(err);
        }
      });
    }
  }
  Object.defineProperty(global, 'FileReader', {
    configurable: true,
    writable: true,
    value: MockFileReader,
  });
}

function restoreFileReader() {
  if (originalFileReaderDescriptor) {
    Object.defineProperty(global, 'FileReader', originalFileReaderDescriptor);
  } else {
    delete global.FileReader;
  }
}

test.afterEach(() => {
  cleanup();
  delete global.fetch;
  restoreFileReader();
});

test.after(async () => {
  delete global.fetch;
  restoreFileReader();
  Module._resolveFilename = originalResolveFilename;
  Module._load = originalLoad;
  await cleanupReactDomTestEnvironment(restoreDom);
});

test('useComposerAttachments ignores empty file selections', async () => {
  const useComposerAttachments = loadUseComposerAttachments();
  const { result } = renderHook(() => useComposerAttachments());

  const event = makeChangeEvent([]);
  await act(async () => {
    await result.current.handleFileChange(event);
  });

  assert.equal(result.current.attachments.length, 0);
  assert.equal(result.current.attachError, '');
  assert.equal(result.current.uploading, false);
  assert.equal(event.target.value, 'C:\\fakepath\\selected');
});

test('useComposerAttachments rejects files exceeding MAX_FILE_SIZE (10MB) and unsupported file types', async () => {
  const useComposerAttachments = loadUseComposerAttachments();
  const { result } = renderHook(() => useComposerAttachments());

  const oversizedEvent = makeChangeEvent([
    makeFile('huge.png', 'image/png', 'x', 10 * 1024 * 1024 + 1),
  ]);
  await act(async () => {
    await result.current.handleFileChange(oversizedEvent);
  });

  assert.equal(oversizedEvent.target.value, '');
  assert.equal(result.current.attachments.length, 0);
  assert.equal(result.current.attachError, 'exceed:huge.png');

  const unsupportedEvent = makeChangeEvent([
    makeFile('manual.pdf', 'application/pdf', '%PDF-1.7'),
  ]);
  await act(async () => {
    await result.current.handleFileChange(unsupportedEvent);
  });

  assert.equal(result.current.attachments.length, 0);
  assert.equal(result.current.attachError, 'unsupported:manual.pdf');
});

test('useComposerAttachments warns on text files over MAX_TEXT_SIZE (200KB) while still creating the text attachment', async () => {
  const useComposerAttachments = loadUseComposerAttachments();
  const { result } = renderHook(() => useComposerAttachments());

  const largeText = makeFile('notes.md', '', '# large notes', 200 * 1024 + 1);
  await act(async () => {
    await result.current.handleFileChange(makeChangeEvent([largeText]));
  });

  assert.equal(result.current.attachError, 'textWarn:notes.md');
  assert.equal(result.current.attachments.length, 1);
  assert.equal(result.current.attachments[0].type, 'text');
  assert.equal(result.current.attachments[0].name, 'notes.md');
  assert.equal(result.current.attachments[0].data, '# large notes');
  assert.equal(result.current.attachments[0].mimeType, 'text/plain');
  assert.ok(result.current.attachments[0].id);
});

test('useComposerAttachments handles image upload success, non-ok response, missing url, and thrown fetch error', async () => {
  const useComposerAttachments = loadUseComposerAttachments();
  installMockFileReader();
  const uploadRequests = [];
  let mode = 'ok';

  global.fetch = async (url, init) => {
    uploadRequests.push({ url, init });
    if (mode === 'ok') {
      return new Response(JSON.stringify({ url: '/attachments/photo.png' }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (mode === 'http-error') {
      return new Response(JSON.stringify({ error: 'Server rejected image' }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      });
    }
    if (mode === 'missing-url') {
      return new Response(JSON.stringify({}), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    throw new Error('network down');
  };

  const { result } = renderHook(() => useComposerAttachments());

  // 1. Successful image upload
  await act(async () => {
    await result.current.handleFileChange(makeChangeEvent([
      makeFile('photo.png', 'image/png', 'png-bytes'),
    ]));
  });

  assert.equal(result.current.attachError, '');
  assert.equal(result.current.uploading, false);
  assert.equal(result.current.attachments.length, 1);
  assert.equal(result.current.attachments[0].type, 'image');
  assert.equal(result.current.attachments[0].url, '/attachments/photo.png');
  assert.equal(result.current.attachments[0].data, 'data:image/png;base64,ZmFrZQ==');
  assert.equal(uploadRequests[0].url, '/api/upload');
  assert.equal(uploadRequests[0].init.method, 'POST');
  assert.equal(uploadRequests[0].init.body.get('purpose'), 'attachment');

  // 2. Non-ok response with server error message
  mode = 'http-error';
  await act(async () => {
    await result.current.handleFileChange(makeChangeEvent([
      makeFile('bad.png', 'image/png', 'bad'),
    ]));
  });
  assert.equal(result.current.attachError, 'Server rejected image');
  assert.equal(result.current.attachments.length, 1);

  // 3. Ok response missing url falls back to localized upload failure
  mode = 'missing-url';
  await act(async () => {
    await result.current.handleFileChange(makeChangeEvent([
      makeFile('empty.jpg', 'image/jpeg', 'jpg'),
    ]));
  });
  assert.equal(result.current.attachError, 'uploadFail:empty.jpg');
  assert.equal(result.current.attachments.length, 1);

  // 4. Thrown fetch error sets uploadFail while preserving prior attachments in the same batch
  mode = 'throw';
  await act(async () => {
    await result.current.handleFileChange(makeChangeEvent([
      makeFile('keep.txt', 'text/plain', 'kept text'),
      makeFile('offline.png', 'image/png', 'offline'),
    ]));
  });
  assert.equal(result.current.attachError, 'uploadFail:offline.png');
  assert.deepEqual(
    result.current.attachments.map(att => att.name),
    ['photo.png', 'keep.txt'],
  );
});

test('useComposerAttachments cancelUploads aborts active uploads, keeps completed attachments, and skips remaining files', async () => {
  const useComposerAttachments = loadUseComposerAttachments();
  installMockFileReader();

  let fetchCalls = 0;
  let capturedSignal = null;
  let notifyFetchStarted;
  const fetchStarted = new Promise(resolve => { notifyFetchStarted = resolve; });

  global.fetch = (url, init) => {
    fetchCalls += 1;
    capturedSignal = init.signal;
    notifyFetchStarted();
    return new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => {
        reject(new DOMException('The operation was aborted.', 'AbortError'));
      }, { once: true });
    });
  };

  const { result } = renderHook(() => useComposerAttachments());

  let batchPromise;
  act(() => {
    batchPromise = result.current.handleFileChange(makeChangeEvent([
      makeFile('done.txt', 'text/plain', 'already done'),
      makeFile('slow.png', 'image/png', 'slow-bytes'),
      makeFile('skipped.txt', 'text/plain', 'should not process'),
    ]));
  });

  await fetchStarted;
  await waitFor(() => assert.equal(result.current.uploading, true));

  await act(async () => {
    result.current.cancelUploads();
    await batchPromise;
  });

  assert.equal(capturedSignal.aborted, true);
  assert.equal(fetchCalls, 1);
  assert.equal(result.current.uploading, false);
  assert.equal(result.current.attachError, '');
  assert.deepEqual(
    result.current.attachments.map(att => att.name),
    ['done.txt'],
  );

  // Also cover aborting before the next loop iteration starts (when FileReader resolves after abort).
  let releaseReader;
  installMockFileReader(() => 'data:image/png;base64,MQ==');
  const OriginalMockReader = global.FileReader;
  class DeferredAbortReader extends OriginalMockReader {
    readAsDataURL() {
      releaseReader = () => {
        this.result = 'data:image/png;base64,MQ==';
        this.onload?.();
      };
    }
  }
  global.FileReader = DeferredAbortReader;
  global.fetch = async () => new Response(JSON.stringify({ url: '/attachments/first.png' }), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });

  let secondBatch;
  act(() => {
    secondBatch = result.current.handleFileChange(makeChangeEvent([
      makeFile('first.png', 'image/png', '1'),
      makeFile('never-read.txt', 'text/plain', '2'),
    ]));
  });
  await waitFor(() => assert.equal(typeof releaseReader, 'function'));

  await act(async () => {
    result.current.cancelUploads();
    releaseReader();
    await secondBatch;
  });

  assert.equal(result.current.uploading, false);
  assert.deepEqual(
    result.current.attachments.map(att => att.name),
    ['done.txt', 'first.png'],
  );
});

test('useComposerAttachments supports removeAttachment, clearAttachments, and restoreAttachments ordering', async () => {
  const useComposerAttachments = loadUseComposerAttachments();
  const { result } = renderHook(() => useComposerAttachments());

  await act(async () => {
    await result.current.handleFileChange(makeChangeEvent([
      makeFile('a.txt', 'text/plain', 'A'),
      makeFile('b.txt', 'text/plain', 'B'),
      makeFile('bad.bin', 'application/octet-stream', 'X'),
    ]));
  });

  assert.equal(result.current.attachError, 'unsupported:bad.bin');
  assert.deepEqual(result.current.attachments.map(att => att.name), ['a.txt', 'b.txt']);

  const firstId = result.current.attachments[0].id;
  act(() => {
    result.current.removeAttachment(firstId);
  });
  assert.deepEqual(result.current.attachments.map(att => att.name), ['b.txt']);

  // clearAttachments resets both attachments and attachError.
  act(() => {
    result.current.clearAttachments();
  });
  assert.deepEqual(result.current.attachments, []);
  assert.equal(result.current.attachError, '');

  // Add a newer attachment, then restore failed attachments: restored items prepend in order.
  await act(async () => {
    await result.current.handleFileChange(makeChangeEvent([
      makeFile('new.txt', 'text/plain', 'NEW'),
    ]));
  });

  const restored = [
    { id: 'r-1', type: 'text', name: 'failed-1.txt', data: '1', mimeType: 'text/plain' },
    { id: 'r-2', type: 'text', name: 'failed-2.txt', data: '2', mimeType: 'text/plain' },
  ];
  act(() => {
    result.current.restoreAttachments(restored);
  });

  assert.deepEqual(
    result.current.attachments.map(att => att.name),
    ['failed-1.txt', 'failed-2.txt', 'new.txt'],
  );
});
