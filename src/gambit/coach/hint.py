from .context import ReactiveHintContext, build_reactive_messages
from .llm import LLMClient


def generate_reactive_hint(ctx: ReactiveHintContext, llm: LLMClient) -> str:
    """Generate a 2-4 sentence in-game hint via the configured LLM."""
    messages = build_reactive_messages(ctx)
    return llm.generate(messages, temperature=0.7, max_tokens=400)
