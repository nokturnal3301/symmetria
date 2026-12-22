/**
 * `symmetria/mistral`: Mistral's embedding model for `.search()`:
 * `meaning: mistralEmbed(chunk.title, chunk.content)`. The key is read from
 * `MISTRAL_API_KEY` unless given.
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

const BATCH = 64;

export type MistralOptions = RequestOptions & {
  /** The key to send; `MISTRAL_API_KEY` is read without it. */
  readonly apiKey?: string;
  /** Embedding length of the model; `mistral-embed` has 1,024. */
  readonly size?: number;
  /** Another address for the same API, such as a gateway. */
  readonly baseUrl?: string;
};

/**
 * A Mistral embedding model by its name, for a table's `.search()`: call
 * the result with the columns whose text describes a row.
 */
export const mistral = (model: string, options: MistralOptions = {}) => {
  const request = requestOptions(model, options);

  return embedder(
    options.size ?? 1024,
    (texts) =>
      inBatches(texts, BATCH, async (input) =>
        byIndex(
          (
            await postJson<{ data: { embedding: number[]; index: number }[] }>(
              "Mistral",
              model,
              `${options.baseUrl ?? "https://api.mistral.ai/v1"}/embeddings`,
              {
                Authorization: `Bearer ${apiKey("Mistral", model, options.apiKey, "MISTRAL_API_KEY")}`,
              },
              { input, model },
              request,
            )
          ).data,
        ),
      ),
    { name: model },
  );
};

/**
 * Mistral's `mistral-embed`, 1,024 numbers for each text; the key is read
 * from `MISTRAL_API_KEY`.
 *
 * @example
 * import { mistralEmbed } from "symmetria/mistral";
 * table({ id: int.auto, body: text }).search(({ body }) => ({ about: { meaning: mistralEmbed(body) } }));
 */
export const mistralEmbed = mistral("mistral-embed");
