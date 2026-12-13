import { z } from "zod";
import { FoundryError, fromZodError } from "../runtime/errors";

export const modelTierSchema = z.enum(["fast", "balanced", "powerful"]);
/** Provider-agnostic capability tiers. */
export type ModelTier = z.infer<typeof modelTierSchema>;

export const modelSetNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9._-]*$/, "must match ^[a-z0-9][a-z0-9._-]*$");

export const modelRefSchema = z.union([
  z.strictObject({ tier: modelTierSchema }),
  z.strictObject({ set: modelSetNameSchema }),
  z.strictObject({
    providerID: z.string().min(1),
    modelID: z.string().min(1),
    variant: z.string().min(1).optional(),
  }),
]);
/** A model reference: a `tier`, a named `set`, or an explicit `{ providerID, modelID, variant? }`. */
export type ModelRef = z.infer<typeof modelRefSchema>;

const concreteModelSchema = z.strictObject({
  providerID: z.string().min(1),
  modelID: z.string().min(1),
  variant: z.string().min(1).optional(),
});
/** A resolved concrete model (`{ providerID, modelID }`). */
export type ConcreteModel = z.infer<typeof concreteModelSchema>;

export const modelSetSchema = z
  .array(concreteModelSchema)
  .min(1, "a model set must not be empty")
  .superRefine((models, ctx) => {
    const seen = new Set<string>();
    for (const [index, model] of models.entries()) {
      const key = `${model.providerID}\u0000${model.modelID}\u0000${model.variant ?? ""}`;
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          path: [index],
          message: `duplicate model "${model.providerID}/${model.modelID}${model.variant === undefined ? "" : `@${model.variant}`}"`,
        });
      }
      seen.add(key);
    }
  });
/** One ordered, non-empty fallback list. */
export type ModelSet = z.infer<typeof modelSetSchema>;

export const modelSetsSchema = z.record(modelSetNameSchema, modelSetSchema);
/** Named, task-specific ordered fallback lists. */
export type ModelSets = z.infer<typeof modelSetsSchema>;

/** Validates and returns named model sets; throws `FoundryError("INVALID_DESCRIPTOR")` on invalid input. */
export function defineModelSets(input: unknown): ModelSets {
  const result = modelSetsSchema.safeParse(input);
  if (!result.success) {
    throw fromZodError(result.error, "INVALID_DESCRIPTOR", "Invalid model sets");
  }
  return result.data;
}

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
  modelSets: ModelSets = {},
): ConcreteModel[] {
  let selected: ConcreteModel | readonly ConcreteModel[];
  if (ref === undefined) {
    selected = policy.tiers[policy.defaultTier];
  } else if ("tier" in ref) {
    selected = policy.tiers[ref.tier];
  } else if ("set" in ref) {
    const set = modelSets[ref.set];
    if (set === undefined) {
      throw new FoundryError({
        code: "INVALID_DESCRIPTOR",
        message: `Unknown model set "${ref.set}"`,
      });
    }
    selected = set;
  } else {
    selected = ref;
  }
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
  modelSets: ModelSets = {},
): ConcreteModel {
  return resolveModels(ref, policy, modelSets)[0]!;
}
