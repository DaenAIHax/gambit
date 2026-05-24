from .anthropic_client import AnthropicClient
from .factory import DEFAULT_MODELS as LLM_DEFAULT_MODELS
from .factory import MODELS_BY_PROVIDER as LLM_MODELS_BY_PROVIDER
from .factory import PROVIDERS as LLM_PROVIDERS
from .factory import LLMRouter, make_llm_client
from .gemini_client import GeminiClient
from .llm import LLMClient, MockLLMClient
from .modes import COACH_MODES, REACTIVE_CP_LOSS_THRESHOLD, CoachMode
from .ollama import OllamaClient
from .openai_client import OpenAIClient
from .opponent import (
    OpponentDescriptor,
    OpponentMoveContext,
    build_opponent_messages,
    build_opponent_move_context,
    describe_opponent,
    generate_opponent_explanation,
)
from .persona import (
    DEFAULT_LANGUAGE,
    DEFAULT_PERSONA,
    SUPPORTED_LANGUAGES,
    CoachPersona,
    make_persona,
)

__all__ = [
    "LLMClient",
    "LLMRouter",
    "LLM_DEFAULT_MODELS",
    "LLM_MODELS_BY_PROVIDER",
    "LLM_PROVIDERS",
    "MockLLMClient",
    "OllamaClient",
    "AnthropicClient",
    "GeminiClient",
    "OpenAIClient",
    "make_llm_client",
    "CoachPersona",
    "DEFAULT_PERSONA",
    "DEFAULT_LANGUAGE",
    "SUPPORTED_LANGUAGES",
    "make_persona",
    "CoachMode",
    "COACH_MODES",
    "REACTIVE_CP_LOSS_THRESHOLD",
    "OpponentDescriptor",
    "OpponentMoveContext",
    "build_opponent_messages",
    "build_opponent_move_context",
    "describe_opponent",
    "generate_opponent_explanation",
]
