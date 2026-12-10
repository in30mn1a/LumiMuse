const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { registerTsLoader } = require('./helpers/register-ts-loader.cjs');

registerTsLoader();

const naiImage = require(path.resolve(__dirname, '../src/lib/nai-image.ts'));
const { buildInlinePromptInstruction } = require(path.resolve(__dirname, '../src/lib/inline-image-prompt.ts'));
const {
  DANBOORU_PROMPT_GENERATION_SYSTEM,
  NAI_V5_PROMPT_GENERATION_SYSTEM,
  promptGenerationUserFooterForStyle,
} = require(path.resolve(__dirname, '../src/lib/image-prompt-instructions.ts'));
const { restoreSensitiveImageTagsToPrompt } = require(path.resolve(__dirname, '../src/lib/image-prompt-sensitive-tags.ts'));
const { DEFAULT_IMAGE_GEN_SETTINGS } = require(path.resolve(__dirname, '../src/types/index.ts'));

test('isNaiV5Model matches V5 ids and not V4.5', () => {
  assert.equal(naiImage.isNaiV5Model('nai-diffusion-5-full'), true);
  assert.equal(naiImage.isNaiV5Model('nai-diffusion-5-full-medium'), true);
  assert.equal(naiImage.isNaiV5Model('nai-diffusion-5-curated'), true);
  assert.equal(naiImage.isNaiV5Model('nai-diffusion-5-full-inpainting'), true);
  assert.equal(naiImage.isNaiV5Model('nai-diffusion-5-full-medium-inpainting'), true);
  assert.equal(naiImage.isNaiV5Model('nai-diffusion-4-5-full'), false);
  assert.equal(naiImage.isNaiV5Model('nai-diffusion-4-full'), false);
  assert.equal(naiImage.isNaiV5Model('nai-diffusion-3'), false);
});

test('isNaiV5MediumModel matches only V5 medium ids', () => {
  assert.equal(naiImage.isNaiV5MediumModel('nai-diffusion-5-full-medium'), true);
  assert.equal(naiImage.isNaiV5MediumModel('nai-diffusion-5-full-medium-inpainting'), true);
  assert.equal(naiImage.isNaiV5MediumModel('nai-diffusion-5-full'), false);
  assert.equal(naiImage.isNaiV5MediumModel('nai-diffusion-5-curated'), false);
  assert.equal(naiImage.isNaiV5MediumModel('nai-diffusion-4-5-full'), false);
  assert.equal(naiImage.isNaiV5MediumModel(undefined), false);
});

test('usesNaiV4PromptApi covers V4 family and V5, not V3', () => {
  assert.equal(naiImage.usesNaiV4PromptApi('nai-diffusion-5-full'), true);
  assert.equal(naiImage.usesNaiV4PromptApi('nai-diffusion-5-full-medium'), true);
  assert.equal(naiImage.usesNaiV4PromptApi('nai-diffusion-4-5-full'), true);
  assert.equal(naiImage.usesNaiV4PromptApi('nai-diffusion-4-full'), true);
  assert.equal(naiImage.usesNaiV4PromptApi('nai-diffusion-3'), false);
});

test('resolveImagePromptStyle is nai-v5 only when NAI engine is enabled on a V5 model', () => {
  assert.equal(naiImage.resolveImagePromptStyle(undefined), 'danbooru');
  assert.equal(naiImage.resolveImagePromptStyle({
    enabled: true,
    engine: 'sd',
    nai_model: 'nai-diffusion-5-full',
  }), 'danbooru');
  assert.equal(naiImage.resolveImagePromptStyle({
    enabled: true,
    engine: 'nai',
    nai_model: 'nai-diffusion-4-5-full',
  }), 'danbooru');
  assert.equal(naiImage.resolveImagePromptStyle({
    enabled: false,
    engine: 'nai',
    nai_model: 'nai-diffusion-5-full',
  }), 'danbooru');
  assert.equal(naiImage.resolveImagePromptStyle({
    enabled: true,
    engine: 'nai',
    nai_model: 'nai-diffusion-5-full',
  }), 'nai-v5');
  assert.equal(naiImage.resolveImagePromptStyle({
    enabled: true,
    engine: 'nai',
    nai_model: 'nai-diffusion-5-full-medium',
  }), 'nai-v5');
});

test('resolveImagePromptStyle treats the NAI-format custom API like the NAI engine', () => {
  assert.equal(naiImage.resolveImagePromptStyle({
    enabled: true,
    engine: 'nai_custom',
    nai_model: 'nai-diffusion-5-full',
  }), 'nai-v5');
  assert.equal(naiImage.resolveImagePromptStyle({
    enabled: true,
    engine: 'nai_custom',
    nai_model: 'nai-diffusion-4-5-full',
  }), 'danbooru');
  assert.equal(naiImage.resolveImagePromptStyle({
    enabled: true,
    engine: 'custom',
    nai_model: 'nai-diffusion-5-full',
  }), 'danbooru');
});

test('resolveNaiCustomGenerateUrl completes bare domains and keeps explicit paths', () => {
  const resolve = naiImage.resolveNaiCustomGenerateUrl;
  assert.equal(resolve('https://relay.example'), 'https://relay.example/ai/generate-image');
  assert.equal(resolve('https://relay.example/'), 'https://relay.example/ai/generate-image');
  assert.equal(resolve('  http://relay.example:8080  '), 'http://relay.example:8080/ai/generate-image');
  assert.equal(resolve('https://relay.example/ai/generate-image'), 'https://relay.example/ai/generate-image');
  assert.equal(resolve('https://relay.example/ai/generate-image/'), 'https://relay.example/ai/generate-image');
  assert.equal(resolve('https://relay.example/nai/generate?token=a'), 'https://relay.example/nai/generate?token=a');
  assert.equal(resolve('https://relay.example?token=a'), 'https://relay.example/ai/generate-image?token=a');
  assert.throws(() => resolve('   '), /请先在设置中填写/);
  assert.throws(() => resolve('relay.example'), /地址无效/);
});

test('parseNaiPromptFields splits Prompt / Character / UC and treats POSITIVE as unstructured', () => {
  const structured = naiImage.parseNaiPromptFields(`
Prompt:
1girl, solo, from side, window light
She is sitting by the rainy window.

Character 1:
girl, silver hair, blue eyes, white dress

UC:
text, watermark
`);
  assert.equal(structured.structured, true);
  assert.match(structured.prompt, /1girl, solo/);
  assert.match(structured.prompt, /rainy window/);
  assert.equal(structured.characters[0], 'girl, silver hair, blue eyes, white dress');
  assert.equal(structured.uc, 'text, watermark');

  const legacy = naiImage.parseNaiPromptFields('POSITIVE: 1girl, silver hair, blue eyes');
  assert.equal(legacy.structured, false);
  assert.equal(legacy.prompt, '1girl, silver hair, blue eyes');
  assert.deepEqual(legacy.characters, []);
});

test('buildNaiGenerateRequest uses v4_prompt for V5 and puts appearance in char_captions', () => {
  const cfg = {
    ...DEFAULT_IMAGE_GEN_SETTINGS,
    nai_model: 'nai-diffusion-5-full',
    nai_artist_tags: 'artist:foo',
    quality_tags: 'very aesthetic',
    nai_negative_prompt: 'saved-neg',
  };
  const body = naiImage.buildNaiGenerateRequest(
    'Prompt:\n1girl, from side\n\nCharacter 1:\ngirl, silver hair, blue eyes',
    '',
    cfg,
    { seed: 1, extra_noise_seed: 2 },
  );

  assert.equal(body.model, 'nai-diffusion-5-full');
  assert.equal(body.action, 'generate');
  assert.equal(body.input, 'artist:foo, very aesthetic, 1girl, from side');
  assert.equal(body.parameters.params_version, 4);
  assert.equal(body.parameters.autoSmea, false);
  assert.equal(body.parameters.quality_toggle, true);
  assert.equal(body.parameters.skip_cfg_above_sigma, null);
  assert.equal(body.parameters.tag_hint_transparent_background, false);
  assert.deepEqual(body.parameters.v4_prompt, {
    caption: {
      base_caption: 'artist:foo, very aesthetic, 1girl, from side',
      char_captions: [{
        char_caption: 'girl, silver hair, blue eyes',
        centers: [{ x: 0.5, y: 0.5 }],
      }],
    },
    use_coords: false,
    use_order: true,
  });
});

test('buildNaiGenerateRequest locks Medium effort parameters while keeping scale, size, and captions', () => {
  const cfg = {
    ...DEFAULT_IMAGE_GEN_SETTINGS,
    nai_model: 'nai-diffusion-5-full-medium',
    nai_artist_tags: 'artist:foo',
    quality_tags: 'very aesthetic',
    nai_negative_prompt: 'custom-saved-neg',
    nai_sampler: 'k_dpmpp_2m',
    nai_noise_schedule: 'native',
    nai_steps: 28,
    nai_scale: 6.5,
    nai_cfg_rescale: 0.4,
    nai_width: 1024,
    nai_height: 1024,
  };
  const body = naiImage.buildNaiGenerateRequest(
    'Prompt:\n1girl, from side\n\nCharacter 1:\ngirl, silver hair, blue eyes\n\nUC:\ncustom-uc',
    'request-neg',
    cfg,
    { seed: 1, extra_noise_seed: 2 },
  );

  assert.equal(body.model, 'nai-diffusion-5-full-medium');
  assert.equal(body.parameters.params_version, 4);
  assert.equal(body.parameters.autoSmea, false);
  assert.equal(body.parameters.steps, 14);
  assert.equal(body.parameters.sampler, 'k_euler_ancestral');
  assert.equal(body.parameters.noise_schedule, 'karras');
  assert.equal(body.parameters.cfg_rescale, 0);
  assert.equal(body.parameters.scale, 6.5);
  assert.equal(body.parameters.width, 1024);
  assert.equal(body.parameters.height, 1024);
  assert.equal(body.parameters.negative_prompt, naiImage.NAI_V5_MEDIUM_HEAVY_UC);
  assert.doesNotMatch(body.parameters.negative_prompt, /\bnsfw\b/i);
  assert.equal(body.parameters.v4_negative_prompt.caption.base_caption, naiImage.NAI_V5_MEDIUM_HEAVY_UC);
  assert.deepEqual(body.parameters.v4_negative_prompt.caption.char_captions, [{
    char_caption: '',
    centers: [{ x: 0.5, y: 0.5 }],
  }]);
  assert.equal(body.parameters.v4_prompt.caption.base_caption, 'artist:foo, very aesthetic, 1girl, from side');
  assert.equal(body.parameters.v4_prompt.caption.char_captions[0].char_caption, 'girl, silver hair, blue eyes');
});

test('buildNaiGenerateRequest keeps V4.5 on params_version 3 and autoSmea true', () => {
  const body = naiImage.buildNaiGenerateRequest(
    '1girl, silver hair',
    'request-neg',
    {
      ...DEFAULT_IMAGE_GEN_SETTINGS,
      nai_model: 'nai-diffusion-4-5-full',
      nai_artist_tags: '',
      quality_tags: '',
    },
    { seed: 1, extra_noise_seed: 2 },
  );
  assert.equal(body.parameters.params_version, 3);
  assert.equal(body.parameters.autoSmea, true);
  assert.equal(body.parameters.v4_prompt.caption.base_caption, '1girl, silver hair');
  assert.deepEqual(body.parameters.v4_prompt.caption.char_captions, []);
});

test('V5 inline instruction stays compact and still requires creature Character slots', () => {
  const { NAI_V5_PROMPT_GENERATION_SYSTEM } = require(path.resolve(__dirname, '../src/lib/image-prompt-instructions.ts'));
  const danbooru = buildInlinePromptInstruction('silver hair, blue eyes', '1boy, black hair');
  assert.match(danbooru, /danbooru/);
  assert.match(danbooru, /35 - 70 个标签/);

  const v5 = buildInlinePromptInstruction('silver hair, blue eyes', '1boy, black hair', 'nai-v5');
  assert.match(v5, /NovelAI Diffusion V5/);
  assert.match(v5, /Prompt:/);
  assert.match(v5, /Character 1:/);
  assert.match(v5, /每个出场主体都必须另开 Character N/);
  assert.match(v5, /不能只写女角色把其他生物塞进 Prompt/);
  assert.match(v5, /tag 和自然语言必须混用/);
  assert.match(v5, /禁止纯 tag 串或纯散文/);
  assert.doesNotMatch(v5, /35 - 70 个标签/);
  assert.equal(v5.includes(NAI_V5_PROMPT_GENERATION_SYSTEM), false);
  assert.match(v5, /仅当用户以第三人称完整出场.*需包含用户外貌标签/);
  assert.match(v5, /POV 时用户是镜头.*the viewer's hands/);
  assert.match(v5, /固定外貌标签：silver hair, blue eyes/);
  assert.match(v5, /性器/);
  assert.match(v5, /不要输出 UC/);
  assert.match(danbooru, /性器/);
  assert.match(danbooru, /不要输出 UC 或 NEGATIVE/);
});

test('image prompt instructions do not ask for UC and require genital detail for sex', () => {
  assert.match(DANBOORU_PROMPT_GENERATION_SYSTEM, /性器/);
  assert.match(DANBOORU_PROMPT_GENERATION_SYSTEM, /不要输出 UC、NEGATIVE/);
  assert.doesNotMatch(NAI_V5_PROMPT_GENERATION_SYSTEM, /^- UC：/m);
  assert.doesNotMatch(NAI_V5_PROMPT_GENERATION_SYSTEM, /^UC:/m);
  assert.match(NAI_V5_PROMPT_GENERATION_SYSTEM, /不要输出 UC 或 NEGATIVE/);
  assert.match(NAI_V5_PROMPT_GENERATION_SYSTEM, /性器/);
  assert.match(promptGenerationUserFooterForStyle('nai-v5'), /不要输出 UC/);
  assert.doesNotMatch(promptGenerationUserFooterForStyle('nai-v5'), /Character \/ UC/);
});

test('V5 prompt generation keeps English as the main language without a Chinese fallback instruction', () => {
  assert.match(NAI_V5_PROMPT_GENERATION_SYSTEM, /英文为主。/);
  assert.doesNotMatch(NAI_V5_PROMPT_GENERATION_SYSTEM, /很长、结构复杂|英文容易歧义|句子可以直接写中文/);
});

test('stripGeneratedUndesiredContent drops UC blocks and keeps the positive prompt', () => {
  const structured = naiImage.stripGeneratedUndesiredContent(`Prompt:
1girl, from side

Character 1:
girl, silver hair

UC:
lowres, bad hands`);
  assert.match(structured, /^Prompt:/);
  assert.match(structured, /Character 1:/);
  assert.doesNotMatch(structured, /UC:/);
  assert.doesNotMatch(structured, /lowres/);

  const loose = naiImage.stripGeneratedUndesiredContent('1girl, smile\nUC:\nlowres, bad hands');
  assert.equal(loose, '1girl, smile');
});

test('restoreSensitiveImageTagsToPrompt rejoins into Character 1 for V5 structured prompts', () => {
  const restored = restoreSensitiveImageTagsToPrompt(
    'Prompt:\n1girl, from side\n\nCharacter 1:\ngirl, blue eyes, red hair',
    'blue eyes, 1.3::loli::, red hair',
  );
  assert.match(restored, /^Prompt:/);
  assert.match(restored, /Character 1:/);
  assert.match(restored, /1\.3::loli::/);
  assert.doesNotMatch(restored.split('Character 1:')[0], /loli/);
});

test('V5 structured prompts keep character and user sensitive tags in their own slots', () => {
  const restored = restoreSensitiveImageTagsToPrompt(
    `Prompt:
1girl, 1boy, from side

Character 1:
girl, blue eyes, red hair

Character 2:
boy, short hair, brown eyes`,
    'blue eyes, 1.3::loli::, red hair',
    'short hair, shota, brown eyes',
  );
  const [, char1, char2] = restored.split(/Character [12]:/);
  // 角色的敏感 tag 只进 Character 1，用户的只进 Character 2，互不串栏
  assert.match(char1, /1\.3::loli::/);
  assert.doesNotMatch(char1, /shota/);
  assert.match(char2, /shota/);
  assert.doesNotMatch(char2, /loli/);
});

test('V5 structured prompts rejoin user sensitive tags into Character 3 when a creature occupies Character 2', () => {
  const restored = restoreSensitiveImageTagsToPrompt(
    `Prompt:
1girl, 1other, 1boy

Character 1:
girl, blue eyes, red hair

Character 2:
other, golden retriever, large body, golden fur

Character 3:
boy, short hair, brown eyes`,
    'blue eyes, 1.3::loli::, red hair',
    'short hair, shota, brown eyes',
  );
  const [, char1, char2, char3] = restored.split(/Character [123]:/);
  assert.match(char1, /1\.3::loli::/);
  assert.doesNotMatch(char2, /shota/);
  assert.doesNotMatch(char2, /loli/);
  assert.match(char3, /shota/);
  assert.doesNotMatch(char3, /loli/);
});

test('V5 structured prompts drop user sensitive tags when the user is not on stage', () => {
  const restored = restoreSensitiveImageTagsToPrompt(
    `Prompt:
1girl, solo

Character 1:
girl, blue eyes, red hair`,
    'blue eyes, 1.3::loli::, red hair',
    'short hair, shota, brown eyes',
  );
  assert.match(restored, /1\.3::loli::/);
  // 没有 Character 2 就是用户没出场，用户外貌不得漏进角色栏或主提示词
  assert.doesNotMatch(restored, /shota/);
  assert.doesNotMatch(restored, /Character 2:/);
});

test('danbooru prompts still rejoin character and user sensitive tags into one tag string', () => {
  const restored = restoreSensitiveImageTagsToPrompt(
    '1girl, 1boy, blue eyes, red hair, short hair, brown eyes',
    'blue eyes, 1.3::loli::, red hair',
    'short hair, shota, brown eyes',
  );
  assert.match(restored, /1\.3::loli::/);
  assert.match(restored, /shota/);
});

test('empty character slots are compacted and Character references renumbered together', () => {
  const cfg = { ...DEFAULT_IMAGE_GEN_SETTINGS, nai_model: 'nai-diffusion-5-full', nai_negative_prompt: '' };
  const body = naiImage.buildNaiGenerateRequest(
    `Prompt:
1girl, 1boy
Character 2 is leaning on the railing.

Character 2:
boy, short hair, brown eyes`,
    '',
    cfg,
    { seed: 1, extra_noise_seed: 2 },
  );
  const captions = body.parameters.v4_prompt.caption.char_captions;
  // 空洞压实后只剩一位角色，正文指代必须跟着变成 Character 1，否则绑到不存在的槽位
  assert.equal(captions.length, 1);
  assert.match(captions[0].char_caption, /short hair/);
  assert.match(body.parameters.v4_prompt.caption.base_caption, /Character 1 is leaning/);
  assert.doesNotMatch(body.parameters.v4_prompt.caption.base_caption, /Character 2/);
});

test('non-empty character slots keep their original numbering', () => {
  const cfg = { ...DEFAULT_IMAGE_GEN_SETTINGS, nai_model: 'nai-diffusion-5-full' };
  const body = naiImage.buildNaiGenerateRequest(
    `Prompt:
1girl, 1boy
Character 2 is holding Character 1.

Character 1:
girl, red hair

Character 2:
boy, short hair`,
    '',
    cfg,
    { seed: 1, extra_noise_seed: 2 },
  );
  assert.equal(body.parameters.v4_prompt.caption.char_captions.length, 2);
  assert.match(body.parameters.v4_prompt.caption.base_caption, /Character 2 is holding Character 1/);
});

test('configured negative prompt survives a model-supplied UC and is deduped', () => {
  const cfg = {
    ...DEFAULT_IMAGE_GEN_SETTINGS,
    nai_model: 'nai-diffusion-5-full',
    nai_negative_prompt: 'lowres, bad hands',
  };
  const body = naiImage.buildNaiGenerateRequest(
    `Prompt:
1girl

UC:
bad hands, blurry`,
    '',
    cfg,
    { seed: 1, extra_noise_seed: 2 },
  );
  const neg = body.parameters.negative_prompt;
  // 用户长期配置的负面预设不得被一句临时 UC 顶掉；重复项只留一份
  assert.equal(neg, 'lowres, bad hands, blurry');
});

test('V5 system prompt forbids colon-prefixed Character lines inside Prompt', () => {
  const { NAI_V5_PROMPT_GENERATION_SYSTEM } = require(path.resolve(__dirname, '../src/lib/image-prompt-instructions.ts'));
  assert.match(NAI_V5_PROMPT_GENERATION_SYSTEM, /禁止出现「Character 1:」这种带冒号的行首写法/);
  assert.match(NAI_V5_PROMPT_GENERATION_SYSTEM, /tag 和自然语言可以、也应该混用/);
  assert.match(NAI_V5_PROMPT_GENERATION_SYSTEM, /tag 与自然语言混用/);
});

test('V5 system prompt requires a Character slot for every visible creature', () => {
  const { NAI_V5_PROMPT_GENERATION_SYSTEM } = require(path.resolve(__dirname, '../src/lib/image-prompt-instructions.ts'));
  assert.match(NAI_V5_PROMPT_GENERATION_SYSTEM, /每一个可辨认的主体各占一栏/);
  assert.match(NAI_V5_PROMPT_GENERATION_SYSTEM, /不能只写女角色而把狗\/兽\/其他生物塞进 Prompt 一句带过/);
  assert.match(NAI_V5_PROMPT_GENERATION_SYSTEM, /other, 物种 体型 毛色/);
});

// image_tags 常带 1girl / solo 等计数 tag；它既被要求「完整写入 Character 1」，
// 又被禁止出现在角色栏。规则必须显式指路，否则模型每轮都要自行消解这处矛盾。
test('V5 system prompt routes subject-count tags out of Character slots', () => {
  const {
    NAI_V5_PROMPT_GENERATION_SYSTEM,
    buildNaiV5InlinePromptInstruction,
    appearanceTagsContextLabel,
  } = require(path.resolve(__dirname, '../src/lib/image-prompt-instructions.ts'));

  assert.match(NAI_V5_PROMPT_GENERATION_SYSTEM, /人数\/主体计数 tag 只归 Prompt/);
  assert.match(NAI_V5_PROMPT_GENERATION_SYSTEM, /写进任何 Character 栏/);
  assert.match(NAI_V5_PROMPT_GENERATION_SYSTEM, /是唯一例外，放 Prompt 开头的人数位置/);
  // 用户栏同样要挡计数 tag，否则用户的 1boy 会长进用户 Character 栏
  assert.match(NAI_V5_PROMPT_GENERATION_SYSTEM, /同样只放 Prompt 开头的人数位置，不写进用户栏/);

  assert.match(appearanceTagsContextLabel('nai-v5', 'character'), /不写进角色栏/);
  assert.match(appearanceTagsContextLabel('nai-v5', 'user'), /不写进任何角色栏/);

  const inline = buildNaiV5InlinePromptInstruction('1girl, hindenburg (azur lane), pantyhose', undefined);
  assert.match(inline, /不算外貌，放 Prompt 开头、不写进角色栏/);
});

// POV 失败的根因：用户被开了一个带发色/体型的 Character 栏、句子又写 Character 2 / he，
// NAI 就把用户当完整人物画成旁观视角的双人图。POV 时用户是镜头，只能以 the viewer 和
// 画面边缘的身体部位出现。
test('V5 prompts keep the viewer out of Character slots in POV', () => {
  const {
    NAI_V5_PROMPT_GENERATION_SYSTEM,
    buildNaiV5InlinePromptInstruction,
    appearanceTagsContextLabel,
  } = require(path.resolve(__dirname, '../src/lib/image-prompt-instructions.ts'));

  assert.match(NAI_V5_PROMPT_GENERATION_SYSTEM, /用户不开 Character 栏/);
  assert.match(NAI_V5_PROMPT_GENERATION_SYSTEM, /用户一律叫 the viewer/);
  assert.match(NAI_V5_PROMPT_GENERATION_SYSTEM, /POV（用户是镜头）时都不给用户开栏/);
  assert.match(appearanceTagsContextLabel('nai-v5', 'user'), /POV 时用户就是镜头，不开栏/);

  const inline = buildNaiV5InlinePromptInstruction('silver hair', 'boy, black hair');
  assert.match(inline, /用户以第三人称完整出场（POV 不算）时，需包含用户外貌标签：boy, black hair/);
  assert.match(inline, /用户不开角色栏/);
  assert.match(inline, /称用户为 the viewer/);
});

// 多人画面：句子里的 Character N / 角色真名不能可靠绑定角色栏，改用位置与外观锚点；
// 各人的动作用 source# / target# / mutual# 写进各自角色栏第三行。
test('V5 prompts bind multi-character actions with interaction prefixes, not Character N subjects', () => {
  const {
    NAI_V5_PROMPT_GENERATION_SYSTEM,
    buildNaiV5InlinePromptInstruction,
  } = require(path.resolve(__dirname, '../src/lib/image-prompt-instructions.ts'));

  assert.match(NAI_V5_PROMPT_GENERATION_SYSTEM, /不要用 Character 1 \/ Character 2 当主语/);
  assert.doesNotMatch(NAI_V5_PROMPT_GENERATION_SYSTEM, /写死动作归属/);
  assert.match(NAI_V5_PROMPT_GENERATION_SYSTEM, /source#hug \/ target#hug/);
  assert.match(NAI_V5_PROMPT_GENERATION_SYSTEM, /只有 source# \/ target# \/ mutual# 三种前缀/);

  const inline = buildNaiV5InlinePromptInstruction('silver hair', undefined);
  assert.match(inline, /不要用 Character 1 或角色真名当主语/);
  assert.doesNotMatch(inline, /正文里用 Character 1 指代/);
  assert.match(inline, /source#（发起方）\/ target#（承受方，同一个 tag）\/ mutual#（互相）/);
});

test('NAI_FREE_ASPECT_PRESETS are 64px-aligned and stay within the Opus 1024x1024 free pixel cap', () => {
  const presets = naiImage.NAI_FREE_ASPECT_PRESETS;
  assert.ok(Array.isArray(presets) && presets.length === 9);

  const byRatio = new Map(presets.map(p => [p.ratio, `${p.width}x${p.height}`]));
  assert.equal(byRatio.get('2:3'), '832x1216');
  assert.equal(byRatio.get('3:2'), '1216x832');
  assert.equal(byRatio.get('1:1'), '1024x1024');
  assert.equal(byRatio.get('3:4'), '896x1152');
  assert.equal(byRatio.get('4:3'), '1152x896');
  assert.equal(byRatio.get('9:16'), '768x1344');
  assert.equal(byRatio.get('16:9'), '1344x768');
  assert.equal(byRatio.get('9:21'), '640x1472');
  assert.equal(byRatio.get('21:9'), '1472x640');

  for (const preset of presets) {
    assert.equal(preset.width % 64, 0, `${preset.ratio} width must be a multiple of 64`);
    assert.equal(preset.height % 64, 0, `${preset.ratio} height must be a multiple of 64`);
    assert.ok(
      preset.width * preset.height <= naiImage.NAI_OPUS_FREE_MAX_PIXELS,
      `${preset.ratio} exceeds Opus free pixel limit`,
    );
    assert.deepEqual(naiImage.findNaiAspectPreset(preset.width, preset.height), preset);
  }
  assert.equal(naiImage.findNaiAspectPreset(1024, 1536), null);
});

test('assessNaiSizeStatus distinguishes the Opus limits and invalid dimensions', () => {
  const atLimits = naiImage.assessNaiSizeStatus(1024, 1024, 28);
  assert.equal(atLimits.kind, 'within_limits');
  assert.equal(atLimits.validDimensions, true);
  assert.equal(atLimits.withinFreePixels, true);
  assert.equal(atLimits.withinFreeSteps, true);
  assert.equal(atLimits.pixels, 1048576);
  assert.equal(atLimits.megapixels, '1.05');

  const overPixels = naiImage.assessNaiSizeStatus(1024, 1088, 23);
  assert.equal(overPixels.kind, 'over_pixels');
  assert.equal(overPixels.validDimensions, true);
  assert.equal(overPixels.withinFreePixels, false);

  const overSteps = naiImage.assessNaiSizeStatus(832, 1216, 29);
  assert.equal(overSteps.kind, 'over_steps');
  assert.equal(overSteps.withinFreePixels, true);
  assert.equal(overSteps.withinFreeSteps, false);

  const nonMultiple = naiImage.assessNaiSizeStatus(800, 1200, 23);
  assert.equal(nonMultiple.kind, 'invalid_dimensions');
  assert.equal(nonMultiple.validDimensions, false);

  const zeroDim = naiImage.assessNaiSizeStatus(0, 1024, 23);
  assert.equal(zeroDim.kind, 'invalid_dimensions');
  assert.equal(zeroDim.pixels, 0);
});

test('assessNaiSizeStatus requires positive integer steps for Opus', () => {
  assert.equal(naiImage.assessNaiSizeStatus(832, 1216, 1).kind, 'within_limits');
  for (const steps of [0, -1, 23.5, Number.NaN, Infinity]) {
    const status = naiImage.assessNaiSizeStatus(832, 1216, steps);
    assert.equal(status.kind, 'invalid_steps');
    assert.equal(status.withinFreeSteps, false);
  }
});
