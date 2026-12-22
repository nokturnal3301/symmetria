/**
 * `symmetria/openai`: OpenAI embedding models for `.search()`:
 * `meaning: textEmbedding3Small(chunk.title, chunk.content)`. The key is read
 * from `OPENAI_API_KEY` unless given. `baseUrl` points the same requests at
 * any server that speaks OpenAI's embeddings API (LM Studio, vLLM, a gateway).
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
/**
 * Both text-embedding-3 models are asked for 1,536 numbers: the large one's
 * own 3,072 are more than pgvector indexes (2,000).
 */
const DEFAULT_SIZE = 1536;

export type OpenAIOptions = RequestOptions & {
  /** The key to send; `OPENAI_API_KEY` is read without it. */
  readonly apiKey?: string;
  /** Embedding length; sent as `dimensions`, which text-embedding-3 models accept. */
  readonly size?: number;
  /**
   * A server that speaks OpenAI's embeddings API, such as LM Studio, vLLM or
   * a gateway.
   */
  readonly baseUrl?: string;
};

/**
 * An OpenAI embedding model by its name, for a table's `.search()`: call
 * the result with the columns whose text describes a row.
 *
 * @example
 * import { openai } from "symmetria/openai";
 * const model = openai("text-embedding-3-large", { size: 3072 });
 * table({ id: int.auto, body: text }).search(({ body }) => ({ about: { meaning: model(body).half } }));
 */
export const openai = (model: string, options: OpenAIOptions = {}) => {
  const size = options.size ?? DEFAULT_SIZE;
  // Older and third-party models have one length and refuse the parameter.
  const sized = options.size !== undefined || /^text-embedding-3/.test(model);

  const request = requestOptions(model, options);

  return embedder(
    size,
    (texts) =>
      inBatches(texts, BATCH, async (input) =>
        byIndex(
          (
            await postJson<{ data: { embedding: number[]; index: number }[] }>(
              "OpenAI",
              model,
              `${options.baseUrl ?? "https://api.openai.com/v1"}/embeddings`,
              {
                Authorization: `Bearer ${apiKey("OpenAI", model, options.apiKey, "OPENAI_API_KEY")}`,
              },
              {
                input,
                model,
                encoding_format: "float",
                ...(sized ? { dimensions: size } : {}),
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
 * OpenAI's `text-embedding-3-small`, 1,536 numbers for each text; the key
 * is read from `OPENAI_API_KEY`.
 *
 * @example
 * import { textEmbedding3Small } from "symmetria/openai";
 * table({ id: int.auto, body: text }).search(({ body }) => ({ about: { meaning: textEmbedding3Small(body) } }));
 */
export const textEmbedding3Small = openai("text-embedding-3-small");
/**
 * OpenAI's `text-embedding-3-large`, asked for 1,536 numbers for each
 * text; used like `textEmbedding3Small`.
 */
export const textEmbedding3Large = openai("text-embedding-3-large");
