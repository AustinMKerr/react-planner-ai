/**
 * Deciding what a chat message is asking for.
 *
 * There are two engines behind the chat box. The edit path turns a sentence
 * into a handful of operations against the plan that already exists; the
 * generation path turns a brief into a whole floor, with the model choosing the
 * program and `generate.js` doing the geometry.
 *
 * Sending a brief to the wrong one is what "3 bed 2 bath, 2000 sqft" hit: the
 * edit path has no notion of laying out a dwelling, so it answered that it
 * could not do it. That is a routing bug, not a limitation — the generator
 * handles exactly that request — so the fix is to spot a build request before
 * it is sent anywhere.
 *
 * This is deliberately a small set of rules rather than a model call. Routing
 * has to happen before the request goes out, it has to be instant, and it has
 * to be testable; a classifier round trip would cost a second of latency and a
 * second failure mode to answer a question that "3 bed 2 bath" answers on its
 * face. When the rules are unsure they say so, and the edit path — which now
 * assumes defaults rather than asking — is the safe default.
 */

const NUMBER_WORD = '\\d+(?:\\.5)?|one|two|three|four|five|six|seven|eight|nine|ten|a|an';

/** "3 bed", "two bedroom", "3br" — a count of bedrooms. */
const BEDROOMS = new RegExp(`\\b(?:${NUMBER_WORD})\\s*-?\\s*(?:bed|beds|bedroom|bedrooms|br|bdr|bd)\\b`, 'i');

/** "2 bath", "1.5 baths", "2ba". */
const BATHROOMS = new RegExp(`\\b(?:${NUMBER_WORD})\\s*-?\\s*(?:bath|baths|bathroom|bathrooms|ba)\\b`, 'i');

/** "4 units", "six apartments", "a dozen flats" is not supported and need not be. */
const UNITS = new RegExp(
  `\\b(?:${NUMBER_WORD})\\s+(?:units?|apartments?|flats?|studios?|condos?|homes?|dwellings?|suites?)\\b`,
  'i'
);

/** "2000 sqft", "1,500 square feet", "120 m2". */
const AREA = /\b\d[\d,]*(?:\.\d+)?\s*(?:sq\.?\s*ft\.?|sqft|square\s*f(?:ee|oo)t|ft2|ft²|m2|m²|sqm|square\s*met(?:er|re)s?)\b/i;

/** The thing being asked for is a whole dwelling or building, not a part of one. */
const BUILDING = /\b(?:floor\s?plans?|layouts?|houses?|homes?|apartments?|apts?|flats?|condos?|units?|studios?|duplex(?:es)?|triplex(?:es)?|town\s?homes?|townhouses?|buildings?|floors?|cabins?|bungalows?|villas?)\b/i;

/** Asking for something to exist that does not yet. */
const CREATE = /\b(?:generate|create|design|build|draw|lay\s?out|layout|plan out|make me|give me|i\s+(?:want|need)|need\s+an?|start\s+(?:a|with)|new)\b/i;

/*
 * Verbs that only make sense against something already drawn. Their presence
 * settles the question: "move the bedroom" is an edit no matter how many other
 * words in the sentence look like a brief.
 *
 * "add" and "put" are deliberately absent — "add a 2 bed unit next to it" is a
 * build request, and "add a sofa" scores nothing else, so it routes to the edit
 * path on its own.
 */
const EDIT = /\b(?:move|shift|drag|slide|rotate|turn|flip|delete|remove|erase|clear|resize|widen|narrow|shrink|enlarge|extend|stretch|rename|swap|align|snap|recolou?r|undo|redo|select)\b/i;

/**
 * Should this prompt be built as a new floorplan rather than merged as an edit?
 *
 * @param {string} prompt raw text the user typed
 * @param {object} [context]
 * @param {boolean} [context.hasSelection] something is selected in the plan —
 *        strong evidence the user means "do this to THAT", so never generate
 * @returns {boolean}
 */
export function looksLikeGeneration(prompt, context) {
  const text = typeof prompt === 'string' ? prompt : '';
  if (!text.trim()) return false;
  if (context && context.hasSelection) return false;
  if (EDIT.test(text)) return false;

  let score = 0;
  if (BEDROOMS.test(text)) score += 1;
  if (BATHROOMS.test(text)) score += 1;
  if (UNITS.test(text)) score += 1;
  if (AREA.test(text)) score += 1;

  // Naming the whole thing you want built is worth two program numbers on its
  // own: "design a floorplan" carries no counts but is unmistakable.
  if (CREATE.test(text) && BUILDING.test(text)) score += 2;

  return score >= 2;
}

export default looksLikeGeneration;
