/**
 * The model the agent, router and evaluator blocks run when none is set, and the one sim-auto
 * resolves to when the model router cannot pick a pool model. Kept dependency-free so the
 * executor's constants can read it without loading the provider registry.
 *
 * `NEXT_PUBLIC_DEFAULT_BLOCK_MODEL` exists for packaged deployments that ship their own model
 * endpoint. Dopame sets it to `vllm/generic`, so an agent block added on a machine with no
 * account and no outbound network runs against the bundled OpenAI-compatible endpoint instead
 * of a hosted provider whose key nobody has — and, because `shouldRequireApiKeyForModel`
 * returns false for `vllm/`, the block does not demand an API key it cannot be given.
 * A deployment that does not set it keeps the hosted default.
 */
export const DEFAULT_BLOCK_MODEL =
  process.env.NEXT_PUBLIC_DEFAULT_BLOCK_MODEL?.trim() || 'claude-sonnet-5-5'