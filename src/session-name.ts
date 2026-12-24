/**
 * Session name composition: `<model-abbreviation>:<topic>`.
 *
 * The abbreviation names the primary conversation model, never the topic
 * model that generated the subject, and the provider prefix before the last
 * `/` never appears in the name. Known families map to short readable codes
 * (`deepseek-v4.1-flash` → `ds-v4f`, `claude-opus-5-6` → `cop5.6`,
 * `gpt-6.3-astra` → `gpt6.3a`); an unlisted id falls back to the initials of
 * its `-` segments, keeping version segments verbatim (`beam-contributor`
 * → `bc`), capped so the prefix stays short.
 * shortcut: fallback initials can collide across models — add a family
 * pattern when a collision actually shows up in the session list.
 */
/**
 * `provider/model-id` becomes `model-id`; `deepseek/` has no usable id at all.
 */
export function bareModelId(modelId: string | undefined): string | undefined {
  const id = modelId?.trim();
  if (!id) {
    return undefined;
  }
  const bare = id.slice(id.lastIndexOf("/") + 1).trim();
  return bare.length > 0 ? bare : undefined;
}

const VERSION_SEGMENT = /^v?\d/;

const CLAUDE_VARIANTS: Record<string, string> = {
  fable: "fab",
  haiku: "hai",
  opus: "op",
  sonnet: "son",
};

/** Short code for a lowercase bare model id, or `undefined` when none is usable. */
export function modelAbbreviation(modelId: string | undefined): string | undefined {
  const id = bareModelId(modelId)?.toLowerCase();
  if (!id) {
    return undefined;
  }
  let match = /^deepseek-v(\d+)(?:\.\d+)?-flash$/.exec(id);
  if (match) {
    return `ds-v${match[1]}f`;
  }
  match = /^deepseek-v(\d+(?:\.\d+)?)/.exec(id);
  if (match) {
    return `ds-v${match[1]}`;
  }
  match = /^claude-(opus|sonnet|haiku|fable)-(\d+)-(\d+)$/.exec(id);
  if (match) {
    return `c${CLAUDE_VARIANTS[match[1]]}${match[2]}.${match[3]}`;
  }
  match = /^claude-([a-z]+)-(\d+)-(\d+)$/.exec(id);
  if (match) {
    return `c${match[1].slice(0, 2)}${match[2]}.${match[3]}`;
  }
  match = /^gpt-(\d+(?:\.\d+)?)(?:-([a-z]+))?/.exec(id);
  if (match) {
    return `gpt${match[1]}${match[2]?.[0] ?? ""}`;
  }
  match = /^muse-ember-(\d+(?:\.\d+)?)/.exec(id);
  if (match) {
    return `me${match[1]}`;
  }
  match = /^muse-([a-z]+)-(\d+(?:\.\d+)?)/.exec(id);
  if (match) {
    return `m${match[1][0]}${match[2]}`;
  }
  match = /^glm-(\d+(?:\.\d+)?)-flash$/.exec(id);
  if (match) {
    return `glm${match[1]}f`;
  }
  match = /^glm-(\d+(?:\.\d+)?)/.exec(id);
  if (match) {
    return `glm${match[1]}`;
  }
  match = /^gemini-([a-z]+)/.exec(id);
  if (match) {
    return `gem${match[1][0]}`;
  }
  match = /^qwen(\d+)-(\d+[a-z0-9]*)/.exec(id);
  if (match) {
    return `q${match[1]}${match[2]}`;
  }
  match = /^qwen(\d+(?:\.\d+)?)/.exec(id);
  if (match) {
    return `q${match[1]}`;
  }
  match = /^mimo-v(\d+(?:\.\d+)?)-flash$/.exec(id);
  if (match) {
    return `mimo${match[1]}f`;
  }
  match = /^mimo-v(\d+(?:\.\d+)?)/.exec(id);
  if (match) {
    return `mimo${match[1]}`;
  }
  const abbreviation = id
    .split("-")
    .filter((segment) => segment.length > 0)
    .map((segment) => (VERSION_SEGMENT.test(segment) ? segment : segment[0]))
    .join("")
    .slice(0, 10);
  return abbreviation.length > 0 ? abbreviation : undefined;
}

export function composeSessionName(
  modelId: string | undefined,
  topic: string,
): string | undefined {
  const abbreviation = modelAbbreviation(modelId);
  if (!abbreviation) {
    return undefined;
  }
  return `${abbreviation}:${topic}`;
}
