import type { BackendProfile, Capability, ContentPart, ModelRoute, TurnInput } from './types.ts';
import { RoutingError } from './types.ts';

export function parts(content: TurnInput['messages'][number]['content']): readonly ContentPart[] {
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
}
export function textOf(content: TurnInput['messages'][number]['content']): string {
  return parts(content)
    .filter((p) => p.type === 'text')
    .map((p) => (p.type === 'text' ? p.text : ''))
    .join('');
}
export function imageBytes(dataUrl: string): number {
  const match = /^data:image\/(png|jpeg|webp);base64,([A-Za-z0-9+/]+={0,2})$/.exec(dataUrl);
  if (!match || match[2]!.length % 4 !== 0) throw new RoutingError('invalid_image_data');
  const encoded = match[2]!;
  const buffer = Buffer.from(encoded, 'base64');
  if (buffer.toString('base64') !== encoded || buffer.length === 0)
    throw new RoutingError('invalid_image_data');
  // MIME signatures prevent obvious format confusion; decoding is the backend's job.
  const kind = match[1];
  if (
    (kind === 'png' &&
      !buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) ||
    (kind === 'jpeg' && !(buffer[0] === 255 && buffer[1] === 216 && buffer[2] === 255)) ||
    (kind === 'webp' &&
      !(buffer.toString('ascii', 0, 4) === 'RIFF' && buffer.toString('ascii', 8, 12) === 'WEBP'))
  )
    throw new RoutingError('invalid_image_data');
  return buffer.length;
}

export function requiredCapabilities(input: TurnInput): Capability[] {
  const required: Capability[] = ['text'];
  if (input.output === 'json' || input.responseSchema) required.push('json');
  if (input.responseSchema) required.push('json-schema');
  if (input.tools?.length) required.push('function-calling');
  if (input.messages.some((m) => parts(m.content).some((p) => p.type === 'image')))
    required.push('vision');
  return required;
}

export function assertProfile(profile: BackendProfile): void {
  if (
    !profile ||
    !['openai-responses', 'openai-chat', 'mock'].includes(profile.protocol) ||
    !profile.deployment ||
    !Array.isArray(profile.models) ||
    !profile.models.length ||
    profile.models.some((m) => typeof m !== 'string' || !m) ||
    !Array.isArray(profile.capabilities) ||
    profile.capabilities.some(
      (c) => !['text', 'json', 'vision', 'json-schema', 'function-calling'].includes(c),
    ) ||
    (profile.toolCalling !== undefined &&
      (typeof profile.toolCalling.strictSchemas !== 'boolean' ||
        !Array.isArray(profile.toolCalling.choices) ||
        profile.toolCalling.choices.some(
          (c) => !['auto', 'required', 'none', 'named'].includes(c),
        ))) ||
    (profile.imageDetails !== undefined &&
      (!Array.isArray(profile.imageDetails) ||
        profile.imageDetails.some((d) => !['auto', 'low', 'high'].includes(d)))) ||
    !profile.limits ||
    [
      'maxInputChars',
      'maxOutputTokens',
      'maxImages',
      'maxImageBytes',
      'maxTools',
      'maxSchemaBytes',
    ].some((k) => {
      const n = profile.limits[k as keyof BackendProfile['limits']];
      return !Number.isSafeInteger(n) || n < 0;
    }) ||
    (profile.internalText !== undefined &&
      (profile.internalText !== true ||
        profile.protocol !== 'openai-responses' ||
        profile.limits.maxImages !== 0 ||
        profile.limits.maxTools !== 0))
  )
    throw new RoutingError('invalid_backend_profile');
}

export function supportReasons(input: TurnInput, route: ModelRoute): string[] {
  const required = requiredCapabilities(input);
  const reasons: string[] = [];
  if (required.some((c) => !route.capabilities.includes(c))) reasons.push('capability_missing');
  const profile = route.backend;
  if (
    input.messages.some((m) => m.dataClass === 'internal') &&
    (!route.network || !route.allowedDataClasses.includes('internal') || !profile?.internalText)
  )
    reasons.push('internal_text_not_supported');
  if (!profile) {
    if (required.some((c) => !['text', 'json'].includes(c)))
      reasons.push('backend_profile_required');
    return reasons;
  }
  assertProfile(profile);
  if (
    !profile.models.includes(route.model) ||
    required.some((c) => !profile.capabilities.includes(c))
  )
    reasons.push('backend_capability_missing');
  const allParts = input.messages.flatMap((m) => [...parts(m.content)]);
  const images = allParts.filter((p) => p.type === 'image');
  if (images.some((p) => p.type === 'image' && !profile.imageDetails?.includes(p.detail ?? 'auto')))
    reasons.push('image_detail_unsupported');
  const choice = typeof input.toolChoice === 'object' ? 'named' : (input.toolChoice ?? 'auto');
  if (input.tools?.length && !profile.toolCalling?.choices.includes(choice))
    reasons.push('tool_choice_unsupported');
  const chars = allParts.reduce((n, p) => n + (p.type === 'text' ? p.text.length : 0), 0);
  const schemaBytes = Buffer.byteLength(
    JSON.stringify([input.responseSchema ?? null, input.tools ?? []]),
  );
  if (
    chars > profile.limits.maxInputChars ||
    (input.maxOutputTokens ?? 256) > profile.limits.maxOutputTokens ||
    images.length > profile.limits.maxImages ||
    images.some(
      (p) => p.type === 'image' && imageBytes(p.dataUrl) > profile.limits.maxImageBytes,
    ) ||
    (input.tools?.length ?? 0) > profile.limits.maxTools ||
    ((input.responseSchema || input.tools?.length) && schemaBytes > profile.limits.maxSchemaBytes)
  )
    reasons.push('backend_limit_exceeded');
  return reasons;
}

/** Catalog is intent, adapter profile is implemented/configured support; require both. */
export function assertAdapterSupport(
  input: TurnInput,
  route: ModelRoute,
  actual?: BackendProfile,
): void {
  if (supportReasons(input, route).length) throw new RoutingError('request_not_supported');
  if (route.backend) {
    if (!actual) throw new RoutingError('adapter_profile_required');
    assertProfile(actual);
    const canonical = (p: BackendProfile) =>
      JSON.stringify([
        p.protocol,
        p.deployment,
        [...p.models].sort(),
        [...p.capabilities].sort(),
        p.toolCalling ? [p.toolCalling.strictSchemas, [...p.toolCalling.choices].sort()] : null,
        p.imageDetails ? [...p.imageDetails].sort() : null,
        p.limits.maxInputChars,
        p.limits.maxOutputTokens,
        p.limits.maxImages,
        p.limits.maxImageBytes,
        p.limits.maxTools,
        p.limits.maxSchemaBytes,
        p.internalText ?? false,
      ]);
    if (canonical(route.backend) !== canonical(actual))
      throw new RoutingError('adapter_profile_mismatch');
  } else if (actual && supportReasons(input, { ...route, backend: actual }).length)
    throw new RoutingError('request_not_supported');
}
