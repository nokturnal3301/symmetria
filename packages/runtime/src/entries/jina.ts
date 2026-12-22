/**
 * `symmetria/jina`: Jina AI embedding models for `.search()`:
 * `meaning: jinaV3(chunk.title, chunk.content)`. The key is read from
 * `JINA_API_KEY` unless given.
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

const BATCH = 128;

export type JinaOptions = RequestOptions & {
  /** The key to send; `JINA_API_KEY` is read without it. */
  readonly apiKey?: string;
  /** Embedding length; sent as `dimensions` when given. */
  readonly size?: number;
  /** Another address for the same API, such as a gateway. */
  readonly baseUrl?: string;
};

/**
 * A Jina AI embedding model by its name, for a table's `.search()`: call
 * the result with the columns whose text describes a row.
 */
export const jina = (model: string, options: JinaOptions = {}) => {
  const request = requestOptions(model, options);

  return embedder(
    options.size ?? 1024,
    (texts, kind) =>
      inBatches(texts, BATCH, async (input) =>
        byIndex(
          (
            await postJson<{ data: { embedding: number[]; index: number }[] }>(
              "Jina",
              model,
              `${options.baseUrl ?? "https://api.jina.ai/v1"}/embeddings`,
              {
                Authorization: `Bearer ${apiKey("Jina", model, options.apiKey, "JINA_API_KEY")}`,
              },
              {
                input,
                model,
                task:
                  kind === "query" ? "retrieval.query" : "retrieval.passage",
                ...(options.size !== undefined
                  ? { dimensions: options.size }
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
 * Jina's `jina-embeddings-v3`, 1,024 numbers for each text; the key is
 * read from `JINA_API_KEY`.
 *
 * @example
 * import { jinaV3 } from "symmetria/jina";
 * table({ id: int.auto, body: text }).search(({ body }) => ({ about: { meaning: jinaV3(body) } }));
 */
export const jinaV3 = jina("jina-embeddings-v3");
