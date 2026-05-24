from mrblunder.coach.llm import MockLLMClient


def test_mock_reports_message_counts():
    client = MockLLMClient()
    out = client.generate(
        [
            {"role": "system", "content": "you are a coach"},
            {"role": "user", "content": "review this game"},
        ]
    )
    assert "1 system message(s)" in out
    assert "1 user message(s)" in out


def test_mock_includes_user_preview():
    client = MockLLMClient()
    out = client.generate([{"role": "user", "content": "hello world"}])
    assert "hello world" in out


def test_mock_truncates_long_user_message():
    client = MockLLMClient()
    long = "x" * 1000
    out = client.generate([{"role": "user", "content": long}])
    # preview is capped at 600 chars
    assert "x" * 600 in out
    assert "x" * 1000 not in out


def test_model_name_property():
    client = MockLLMClient(model_name="custom-mock")
    assert client.model_name == "custom-mock"
