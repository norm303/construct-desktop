"""Picks which model should answer a request.

Clear-cut cases are decided by cheap heuristics; ambiguous ones are sent to the
small "fast" model as a classifier. Any failure falls back to the default route.
"""
import asyncio
import re

CODE_HINTS = re.compile(
    r"```|\b(def|class|function|const|let|import|return|async|await|SELECT|INSERT|"
    r"python|javascript|typescript|rust|golang|java|c\+\+|swift|kotlin|sql|bash|regex|"
    r"stack ?trace|traceback|exception|compile|bug|refactor|unit test|api|json|yaml|"
    r"dockerfile|npm|pip|git)\b", re.I)
REASON_HINTS = re.compile(
    r"\b(prove|proof|derive|step[- ]by[- ]step|reason|think (hard|carefully)|puzzle|riddle|"
    r"probability|calculate|equation|integral|optimi[sz]e|trade-?offs?|strategy|plan out|"
    r"analy[sz]e|compare .* and|pros and cons|why does|root cause)\b", re.I)
MEDICAL_HINTS = re.compile(
    r"\b(symptoms?|diagnos\w*|medications?|medicines?|prescri\w+|dosages?|doses?|side effects?|"
    r"mg|mcg|doctor|physician|nurse|clinic(al)?|hospital|patient|disease|infection|fever|rash|"
    r"pain(ful)?|ache|nausea|vomit\w*|diarrh\w+|cough|headache|migraine|allerg\w+|asthma|"
    r"diabet\w+|insulin|blood (pressure|sugar|test|work)|cholesterol|thyroid|cancer|tumou?r|"
    r"heart (attack|rate|disease)|stroke|pregnan\w+|vaccin\w+|antibiotics?|ibuprofen|"
    r"paracetamol|acetaminophen|x-?ray|mri|ct scan|ultrasound|lab results?|biopsy|"
    r"surgery|injur\w+|fracture|sprain|wound|mole|lesion|skin condition|mental health|"
    r"anxiety|depression|adhd|dementia)\b", re.I)
SMALLTALK = re.compile(r"^\s*(hi|hello|hey|thanks|thank you|ok|okay|yo|sup|good (morning|night))\b", re.I)


def is_medical(text: str) -> bool:
    """A health question: two medical terms, or one in a short question."""
    hits = len(MEDICAL_HINTS.findall(text))
    return hits >= 2 or (hits == 1 and len(text) < 200)


def heuristic(text: str) -> tuple[str | None, str]:
    t = text.strip()
    if len(t) < 40 and SMALLTALK.match(t):
        return "fast", "small talk"
    code = len(CODE_HINTS.findall(t))
    if code < 2 and "```" not in t and is_medical(t):
        return "medical", "health question"
    reason = len(REASON_HINTS.findall(t))
    if "```" in t or code >= 3:
        return "code", "code detected"
    if reason >= 2 or (reason and len(t) > 600):
        return "reasoning", "multi-step reasoning"
    if len(t) < 60 and not code and not reason:
        return "fast", "short question"
    return None, ""


async def classify(ollama, models: dict, cfg: dict, text: str) -> tuple[str, str]:
    routes = {k: v["description"] for k, v in models.items()}
    prompt = (
        "Pick the best model for the user's request. Options:\n"
        + "\n".join(f"- {k}: {d}" for k, d in routes.items())
        + '\nReply with JSON only: {"route": "<option>"}\n\nRequest:\n' + text[:2000]
    )
    raw = await asyncio.wait_for(
        ollama.chat(models[cfg["classifier_route"]]["name"],
                    [{"role": "user", "content": prompt}],
                    options={"temperature": 0, "num_predict": 20}, fmt="json"),
        timeout=cfg["classifier_timeout_s"])
    m = re.search(r'"route"\s*:\s*"(\w+)"', raw)
    if m and m.group(1) in models:
        return m.group(1), "classifier"
    raise ValueError(raw)


async def route(ollama, config: dict, text: str, available: set[str] | None = None) -> tuple[str, str]:
    """Returns (route_key, reason)."""
    rcfg = config["router"]
    # Large "exclusive" models are never picked automatically: loading one unloads the rest.
    models = {k: v for k, v in config["models"].items() if v.get("auto", True)}
    choice, why = heuristic(text)
    if choice not in models:          # e.g. the medical model isn't in Auto
        choice, why = None, ""
    if choice is None and rcfg.get("use_classifier"):
        try:
            choice, why = await classify(ollama, models, rcfg, text)
        except Exception:
            choice = None
    if choice is None:
        choice, why = rcfg["default_route"], "default"
    # If the chosen model isn't pulled, fall back to one that is.
    if available is not None and models[choice]["name"] not in available:
        for alt in (rcfg["default_route"], "general", "fast", *models):
            if models.get(alt, {}).get("name") in available:
                return alt, f"{why}; {choice} not installed"
    return choice, why
