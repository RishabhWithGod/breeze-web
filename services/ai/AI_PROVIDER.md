# Plugging your AI model into the takeoff engine

The takeoff engine (`services/ai`) counts symbols on its own: sheet reading, legend reading with keyword
rules, shape matching in four rotations, light fixture schedules, confidence scores, find similar and
measuring are all plain code. An AI model is optional. It adds the reading jobs that need judgment.

Everything the engine asks a model goes through one class: **`AIProvider` in `breeze_ai/llm.py`**.
With no provider set (`AI_PROVIDER` empty), those jobs are skipped and every takeoff still finishes.

## The nine methods

| Method | Input | Returns | Used for |
|---|---|---|---|
| `map_legend` | legend row texts | `{index, kind, category, commodityHint}` per row | legend rows the keyword rules don't know |
| `read_panel_schedules` | one sheet's text with `[x, y]` positions | `{panel, voltage, circuits[]}` per schedule | panel schedules |
| `verify_matches` | legend symbol image, its name, crops | True/False/None per crop | second look at unsure matches |
| `find_symbols` | legend `[(name, image)]`, plan tile image | `{symbol, x, y}` per device found | finding devices the matcher missed |
| `find_fixtures` | fixture types `[(tag, description)]`, tile | `{type, x, y}` per fixture | counting light fixtures by type |
| `verify_fixtures` | tag, description, crops, at_tag | True/False/None per crop | close-up check of fixtures |
| `build_legend` | plan tile image | `{name, kind, x0, y0, x1, y1}` per symbol | sets with no legend |
| `read_fixture_types` | image of part of a sheet | `{tag, description, manufacturer, model}` per type | fixture schedules the text reader missed |

Images are 8-bit grayscale numpy arrays. Tile positions are 0 to 1000 across the image, top left is (0, 0).
`KINDS` and `CATEGORIES` in `llm.py` list the allowed values, and `SCHEMAS` has every output as JSON Schema.
You can implement only some methods: the rest are skipped, exactly as with no provider.

## Steps

1. Write your own module, for example `my_ai.py` next to `breeze_ai/`:

   ```python
   import os
   from breeze_ai.llm import AIProvider, SCHEMAS

   class MyProvider(AIProvider):
       def __init__(self, cap_usd):
           super().__init__(cap_usd)
           self.key = os.environ["MY_AI_KEY"]

       def read_panel_schedules(self, page_text):
           self.begin_request()                      # stops at the per-takeoff spend cap
           reply, tokens_in, tokens_out, usd = call_my_model(page_text, SCHEMAS["read_panel_schedules"])
           self.record_usage(tokens_in, tokens_out, usd)
           return reply["panels"]
   ```

2. Set `AI_PROVIDER=my_ai:MyProvider` and your key in `services/ai/.env`. `AI_JOB_CAP_USD` caps spend per takeoff.
3. If your account runs out of credit or the key is refused, call `self.mark_unavailable("credit")` or `("key")`.
   The rest of that takeoff skips the AI and the operator gets an alert; users never see a vendor name.
4. Try it: `python -m breeze_ai.cli analyze plans.pdf --out result.json` (add `--no-llm` to compare without it).

`tests/test_takeoff.py` has a `FakeProvider` that shows the exact shapes each method returns.

## Breezy (the in-app helper)

Breezy's free-text answers use a separate small interface on the Node side:
`server/src/services/assistantProvider.ts`. Implement `AssistantProvider.answer({ system, prompt, maxTokens })`
to return plain text, and return your class from `getAssistantProvider()`. Without it Breezy stays in guide mode
(its built-in walkthroughs still work).

## What never needs the AI

The 3D Building view, walls and floors, circuits and wiring, model checks and OBJ/DXF/CSV exports are built in the
browser from the PDF's linework and the takeoff's item positions. They work with any engine that writes the result
file in `contracts/ai-analyze-result.schema.json`. The second engine in `services/custom-ai` uses no outside AI at all.
