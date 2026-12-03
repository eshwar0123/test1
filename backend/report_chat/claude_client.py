"""The only file that talks to Claude."""
import logging

import anthropic

from . import config
from .prompt import build_system

log = logging.getLogger("uvicorn.error")

BUSY = "The assistant is not available right now. Please try again in a few minutes."


async def ask_claude(clean_text: str, history: list, question: str):
    """Yields ("text", piece) while the answer arrives, then one ("done", usage) or ("error", message)."""
    key = config.api_key()
    if not key:
        log.error("[report-chat] REPORT_CHAT_API_KEY is empty")
        yield "error", BUSY
        return
    try:
        async with anthropic.AsyncAnthropic(api_key=key, timeout=60.0) as client:
            async with client.beta.messages.stream(
                model=config.model(),
                max_tokens=8000,                                  # includes Claude's hidden thinking
                thinking={"type": "adaptive"},
                output_config={"effort": config.effort()},
                system=build_system(clean_text),
                messages=history + [{"role": "user", "content": question}],
                betas=["server-side-fallback-2026-07-01"],
                extra_body={"fallbacks": "default"},              # the anthropic version on AWS has no typed "default"; some declined requests are retried on another Claude model
            ) as stream:
                async for piece in stream.text_stream:
                    yield "text", piece
                final = await stream.get_final_message()
    except anthropic.AuthenticationError:
        log.error("[report-chat] Claude rejected the API key")
        yield "error", BUSY
    except anthropic.RateLimitError:
        log.warning("[report-chat] Claude rate limit reached")
        yield "error", BUSY
    except anthropic.APIStatusError as e:
        log.error("[report-chat] Claude API error %s: %s", e.status_code, e.message)
        yield "error", BUSY
    except anthropic.APIConnectionError:                          # includes timeouts
        log.error("[report-chat] Could not reach Claude")
        yield "error", BUSY
    except anthropic.APIError as e:                               # error sent in the middle of a stream
        log.error("[report-chat] Claude stream error: %s", e.message)
        yield "error", BUSY
    else:
        if final.stop_reason == "refusal":
            yield "error", "I can't help with that question. Please ask your doctor, or ask something else about the report."
        elif final.stop_reason == "max_tokens":
            yield "error", "The answer was cut off. Please ask a shorter or simpler question."
        else:
            u = final.usage
            yield "done", {"model": final.model, "input": u.input_tokens, "output": u.output_tokens,
                           "cache_write": u.cache_creation_input_tokens or 0, "cache_read": u.cache_read_input_tokens or 0}
