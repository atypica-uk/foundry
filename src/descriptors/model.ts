import { z } from "zod";
import { fromZodError } from "../runtime/errors";

export const modelTierSchema = z.enum(["fast", "balanced", "powerful"]);
/** Provider-agnostic capability tiers. */
export type ModelTier = z.infer<typeof modelTierSchema>;

export const modelRefSchema = z.union([
  z.strictObject({ tier: modelTierSchema }),
  z.strictObject({
    providerID: z.string().min(1),
    modelID: z.string().min(1),
    variant: z.string().min(1).optional(),
  }),
]);
/** A model reference: a `tier` alias or an explicit `{ providerID, modelID, variant? }`. */
export type ModelRef = z.infer<typeof modelRefSchema>;

const concreteModelSchema = z.strictObject({
  providerID: z.string().min(1),
  modelID: z.string().min(1),
  variant: z.string().min(1).optional(),
});
/** A resolved concrete model (`{ providerID, modelID }`). */
export type ConcreteModel = z.infer<typeof concreteModelSchema>;

export const tierModelsSchema = z.union([
  concreteModelSchema,
  z.array(concreteModelSchema).min(1),
]);
/** One concrete model or an ordered, non-empty fallback list. */
export type TierModels = z.infer<typeof tierModelsSchema>;

export const modelPolicySchema = z.strictObject({
  tiers: z.strictObject({
    fast: tierModelsSchema,
    balanced: tierModelsSchema,
    powerful: tierModelsSchema,
  }),
  defaultTier: modelTierSchema,
});
/** Maps capability tiers to concrete models or ordered fallback lists and sets the default tier. */
export type ModelPolicy = z.infer<typeof modelPolicySchema>;

/** Validates and returns a `ModelPolicy`; throws `FoundryError("INVALID_DESCRIPTOR")` on invalid input. */
export function defineModelPolicy(input: unknown): ModelPolicy {
  const result = modelPolicySchema.safeParse(input);
  if (!result.success) {
    throw fromZodError(result.error, "INVALID_DESCRIPTOR", "Invalid model policy");
  }
  return result.data;
}

/** Resolves a `ModelRef` (or the policy default) to ordered concrete candidates. */
export function resolveModels(
  ref: ModelRef | undefined,
  policy: ModelPolicy,
): ConcreteModel[] {
  const selected = !ref ? policy.tiers[policy.defaultTier] : "tier" in ref ? policy.tiers[ref.tier] : ref;
  return (Array.isArray(selected) ? selected : [selected]).map((m) => ({
    providerID: m.providerID,
    modelID: m.modelID,
    ...(m.variant === undefined ? {} : { variant: m.variant }),
  }));
}

/** Resolves a `ModelRef` (or the policy default) to its first concrete `{ providerID, modelID }`. */
export function resolveModel(
  ref: ModelRef | undefined,
  policy: ModelPolicy,
): ConcreteModel {
  return resolveModels(ref, policy)[0]!;
}
