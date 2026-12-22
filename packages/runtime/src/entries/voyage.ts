/**
 * `symmetria/voyage`: Voyage AI embedding models for `.search()`:
 * `meaning: voyage4(chunk.title, chunk.content)`. Requests go straight to
 * Voyage's HTTP API; the key is read from `VOYAGE_API_KEY` for each request,
 * not when the model is declared, unless `voyage(model, { apiKey })` names
 * one.
 */
import {
  apiKey,
  byIndex,
  inBatches,
  postJson,
  requestOptions,
  type RequestOptions,
} from "../embedders/http";
import { embedder } from "../schema/search";

/** Voyage accepts up to 1,000 texts per request; smaller batches keep requests under its token limit. */
const BATCH = 128;
/** The output size of the voyage-4 models unless another is asked for. */
const DEFAULT_SIZE = 1024;

export type VoyageOptions = RequestOptions & {
  /** The key to send; `VOYAGE_API_KEY` is read for each request without it. */
  readonly apiKey?: string;
  /** Embedding length; sent to Voyage as `output_dimension` when given. */
  readonly size?: number;
  /** Another address for the same API, such as a gateway. */
  readonly baseUrl?: string;
};

/**
 * A Voyage AI embedding model by its name, for a table's `.search()`: call
 * the result with the columns whose text describes a row.
 *
 * @example
 * import { voyage } from "symmetria/voyage";
 * const model = voyage("voyage-4-large", { timeoutMs: 20_000 });
 * table({ id: int.auto, body: text }).search(({ body }) => ({ about: { meaning: model(body) } }));
 */
export const voyage = (model: string, options: VoyageOptions = {}) => {
  const request = requestOptions(model, options);

  return embedder(
    options.size ?? DEFAULT_SIZE,
    (texts, kind) =>
      inBatches(texts, BATCH, async (input) =>
        byIndex(
          (
            await postJson<{ data: { embedding: number[]; index: number }[] }>(
              "Voyage",
              model,
              `${options.baseUrl ?? "https://api.voyageai.com/v1"}/embeddings`,
              {
                Authorization: `Bearer ${apiKey("Voyage", model, options.apiKey, "VOYAGE_API_KEY")}`,
              },
              {
                input,
                model,
                input_type: kind,
                ...(options.size !== undefined
                  ? { output_dimension: options.size }
                  : {}),
              },
              request,
            )
          ).data,
        ),
      ),
    { name: model },
  );
};

/**
 * Voyage's `voyage-4`, 1,024 numbers for each text; the key is read from
 * `VOYAGE_API_KEY`.
 *
 * @example
 * import { voyage4 } from "symmetria/voyage";
 * table({ id: int.auto, body: text }).search(({ body }) => ({ about: { meaning: voyage4(body) } }));
 */
export const voyage4 = voyage("voyage-4");
/**
 * Voyage's `voyage-4-lite`, 1,024 numbers for each text; used like `voyage4`.
 */
export const voyage4Lite = voyage("voyage-4-lite");
/**
 * Voyage's `voyage-4-large`, 1,024 numbers for each text; used like `voyage4`.
 */
export const voyage4Large = voyage("voyage-4-large");
