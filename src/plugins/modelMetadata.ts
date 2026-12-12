import { z } from "zod";
import { FoundryError } from "../runtime/errors";
import type { ModelMetadata } from "./contract";

const MODEL_ID_MESSAGE = "must be a non-empty id without whitespace";

const modelIdSchema = z
  .string()
  .min(1, "must be a non-empty id")
  .refine((value) => value.trim() === value && !/\s/.test(value), MODEL_ID_MESSAGE);

const cachePricingSchema = z.strictObject({
  read: z.number().nonnegative().optional(),
  write: z.number().nonnegative().optional(),
});

const pricingTierSchema = z.strictObject({
  contextWindow: z.number().int().positive(),
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cache: cachePricingSchema.optional(),
});

const pricingSchema = z.strictObject({
  input: z.number().nonnegative(),
  output: z.number().nonnegative(),
  cache: cachePricingSchema.optional(),
  tiers: z.array(pricingTierSchema).min(1).optional(),
});

const reasoningSchema = z.discriminatedUnion("supported", [
  z.strictObject({ supported: z.literal(false) }),
  z.strictObject({
    supported: z.literal(true),
    toggle: z.boolean().optional(),
    effort: z.array(z.string().min(1)).min(1).optional(),
    budget: z
      .strictObject({
        min: z.number().int().nonnegative().optional(),
        max: z.number().int().nonnegative().optional(),
      })
      .optional(),
  }),
]);

const capabilitiesSchema = z.strictObject({
  tools: z.boolean().optional(),
  input: z.array(z.string().min(1)).min(1).optional(),
  output: z.array(z.string().min(1)).min(1).optional(),
  temperature: z.boolean().optional(),
  reasoning: reasoningSchema.optional(),
});

const variantSchema = z.strictObject({
  id: modelIdSchema,
  headers: z.record(z.string(), z.string()).optional(),
  body: z.record(z.string(), z.json()).optional(),
  settings: z.record(z.string(), z.json()).optional(),
});

/** Validates one model metadata entry, including cross-field constraints. */
export const modelMetadataSchema = z
  .strictObject({
    id: modelIdSchema,
    name: z.string().min(1).optional(),
    family: z.string().min(1).optional(),
    type: z.string().min(1).optional(),
    released: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/, "must use YYYY-MM-DD")
      .refine((value) => !Number.isNaN(Date.parse(value)), "must be a valid date")
      .optional(),
    aliases: z.array(modelIdSchema).min(1).optional(),
    contextWindow: z.number().int().positive(),
    maxOutputTokens: z.number().int().positive(),
    maxInputTokens: z.number().int().positive().optional(),
    pricing: pricingSchema.optional(),
    capabilities: capabilitiesSchema.optional(),
    variants: z.array(variantSchema).min(1).optional(),
  })
  .superRefine((model, ctx) => {
    if (model.maxInputTokens !== undefined && model.maxInputTokens > model.contextWindow) {
      ctx.addIssue({
        code: "custom",
        path: ["maxInputTokens"],
        message: "maxInputTokens must not exceed contextWindow",
      });
    }

    if (model.aliases !== undefined) {
      const aliases = new Set<string>();
      for (const [index, alias] of model.aliases.entries()) {
        if (alias === model.id) {
          ctx.addIssue({
            code: "custom",
            path: ["aliases", index],
            message: "an alias must differ from the model id",
          });
        }
        if (aliases.has(alias)) {
          ctx.addIssue({
            code: "custom",
            path: ["aliases", index],
            message: "aliases must be unique",
          });
        }
        aliases.add(alias);
      }
    }

    if (model.variants !== undefined) {
      const variants = new Set<string>();
      for (const [index, variant] of model.variants.entries()) {
        if (variants.has(variant.id)) {
          ctx.addIssue({
            code: "custom",
            path: ["variants", index, "id"],
            message: "variant ids must be unique",
          });
        }
        variants.add(variant.id);
      }
    }

    if (model.pricing?.tiers !== undefined) {
      let previous = 0;
      for (const [index, tier] of model.pricing.tiers.entries()) {
        if (tier.contextWindow <= previous) {
          ctx.addIssue({
            code: "custom",
            path: ["pricing", "tiers", index, "contextWindow"],
            message: "tiers must be strictly ascending by contextWindow",
          });
        }
        previous = tier.contextWindow;
      }
    }

    const reasoning = model.capabilities?.reasoning;
    if (reasoning?.supported === true && reasoning.budget !== undefined) {
      const { min, max } = reasoning.budget;
      if (min !== undefined && max !== undefined && max < min) {
        ctx.addIssue({
          code: "custom",
          path: ["capabilities", "reasoning", "budget", "max"],
          message: "max must be greater than or equal to min",
        });
      }
    }
  });

/** Validates a metadata list and rejects duplicate ids or name collisions. */
export const modelMetadataListSchema = z
  .array(modelMetadataSchema)
  .superRefine((models, ctx) => {
    const ids = new Set<string>();
    for (const [index, model] of models.entries()) {
      if (ids.has(model.id)) {
        ctx.addIssue({
          code: "custom",
          path: [index, "id"],
          message: `duplicate model id "${model.id}"`,
        });
      }
      ids.add(model.id);
    }

    const names = new Map<string, string>();
    for (const [index, model] of models.entries()) {
      const entries: Array<[string, (string | number)[]]> = [
        [model.id, [index, "id"]],
        ...(model.aliases ?? []).map(
          (alias, aliasIndex) => [alias, [index, "aliases", aliasIndex]] as [string, (string | number)[]],
        ),
      ];
      for (const [name, path] of entries) {
        const existing = names.get(name);
        if (existing !== undefined && existing !== model.id) {
          ctx.addIssue({
            code: "custom",
            path,
            message: `"${name}" collides with model "${existing}"`,
          });
        }
        names.set(name, model.id);
      }
    }
  });

/** Parses and returns a validated metadata list. */
export function parseModelMetadataList(value: unknown, label: string): ModelMetadata[] {
  const result = modelMetadataListSchema.safeParse(value);
  if (result.success) return result.data;
  const issue = result.error.issues[0];
  const path = issue?.path.join(".") ?? "";
  const message =
    path === ""
      ? `${label}: ${issue?.message ?? "invalid model metadata"}`
      : `${label}.${path}: ${issue?.message ?? "invalid value"}`;
  throw new FoundryError({
    code: "INVALID_DESCRIPTOR",
    message,
    details: {
      issues: result.error.issues.map((entry) => ({
        path: entry.path.map(String),
        message: entry.message,
      })),
    },
  });
}
