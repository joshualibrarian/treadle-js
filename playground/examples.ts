/** One example: a bundle of files in the directory form (SPEC §2.7). */
export interface PlaygroundExample {
  id: string;
  title: string;
  files: { path: string; source: string }[];
}

/** The playground's examples, in the order its picker offers them. */
export const EXAMPLES: PlaygroundExample[] = [
  {
    id: "recipe",
    title: "A recipe book, in three locales",
    files: [
      {
        path: "recipe.treadle",
        source: `/// A cook's spoons and cups, sized in millilitres, so they convert with every other volume.
~kitchen: { tsp: 5ml, tbsp: 15ml, cup: 250ml }

/// How much of an ingredient: a weight, a volume, or a count of whole things.
#amount: ~mass | ~volume | #number

/// What every recipe in the book says. Its fields are required unless marked \`?\`.
#recipe: {
  name:        #text
  serves:      #int & 1..12
  diet:        *"any" | "vegetarian" | "vegan"
  ingredients: [ _: #amount ]
  steps:       [ _: #step ]
  prep:        ~duration
  cook:        ~duration
  total:       prep + cook

  /// The ingredients for \`people\`, scaled exactly from those for \`serves\`.
  scaled(people): [ for name, amount in ingredients { (name): amount * people / serves } ]
  /// How many whole batches feed \`people\`.
  batches(people): math.ceil(people / serves)
  /// What to buy for \`people\`, in whole batches, each item named as the pantry names it.
  shopping(people): [ for name, quantity in ingredients { (name): { item: pantry[name], amount: quantity * batches(people) } } ]
}

#step: { text: #text, time?: ~duration }

/// Meet a recipe with it, and its diet is vegan.
#vegan: { diet: "vegan" }

/// Meet a recipe with it, and it says how hot the oven is.
#baked: { oven: ~temperature & 140°C..240°C }
`,
      },
      {
        path: "pantry.treadle",
        source: `/// Everything the book cooks with, by the key a recipe uses; each locale file says what it is called.
#pantry: { _: #text }
pantry:  #pantry & {}
`,
      },
      {
        path: "pancakes.treadle",
        source: `pancakes: #recipe & {
  serves:      4
  diet:        "vegetarian"
  ingredients: [ flour: 200g, milk: 300ml, eggs: 2, sugar: 1tbsp, butter: 20g ]
  steps:       [ mix: {}, rest: { time: 30min }, fry: { time: 3min } ]
  prep:        10min
  cook:        15min
}
`,
      },
      {
        path: "scramble.treadle",
        source: `scramble: #recipe & #vegan & {
  serves:      2
  ingredients: [ tofu: 300g, oil: 1tbsp, turmeric: 1tsp, spinach: 100g ]
  steps:       [ crumble: {}, fry: { time: 8min }, wilt: { time: 2min } ]
  prep:        5min
  cook:        10min
}
`,
      },
      {
        path: "muffins.treadle",
        source: `muffins: #recipe & #baked & {
  serves:      12
  diet:        "vegetarian"
  ingredients: [ flour: 2cup, sugar: 150g, bakingPowder: 2tsp, milk: 1cup, eggs: 2, oil: 5tbsp, blueberries: 150g ]
  steps:       [ mix: {}, fill: {}, bake: { time: 22min } ]
  oven:        200°C
  prep:        15min
  cook:        22min
}
`,
      },
      {
        path: "locale/en.treadle",
        source: `#recipe: {
  name:        { @name: { full: "Recipe" } }
  serves:      { @name: { full: "Serves" } }
  diet:        { @name: { full: "Suitable for" } }
  ingredients: { @name: { full: "Ingredients" } }
  steps:       { @name: { full: "Method" } }
  prep:        { @name: { full: "Preparation" } }
  cook:        { @name: { full: "Cooking" } }
  total:       { @name: { full: "Total time" } }
}

pantry: {
  flour: "plain flour", milk: "milk", eggs: "eggs", sugar: "caster sugar", butter: "butter"
  bakingPowder: "baking powder", oil: "sunflower oil", blueberries: "blueberries"
  tofu: "firm tofu", turmeric: "ground turmeric", spinach: "spinach"
}

pancakes: {
  name: "Pancakes"
  steps: [
    mix:  { text: "Whisk the flour, milk, eggs and sugar into a smooth batter." }
    rest: { text: "Leave the batter to rest." }
    fry:  { text: "Fry a ladleful at a time in a little butter." }
  ]
}

scramble: {
  name: "Tofu scramble"
  steps: [
    crumble: { text: "Crumble the tofu with your fingers." }
    fry:     { text: "Fry it in the oil with the turmeric." }
    wilt:    { text: "Stir in the spinach until it wilts." }
  ]
}

muffins: {
  name: "Blueberry muffins"
  steps: [
    mix:  { text: "Stir the wet ingredients into the dry, then fold in the blueberries." }
    fill: { text: "Spoon the batter into a lined twelve-hole tin." }
    bake: { text: "Bake at \${oven} until golden." }
  ]
}
`,
      },
      {
        path: "locale/en-US.treadle",
        source: `pantry: { flour: "all-purpose flour", sugar: "granulated sugar", oil: "vegetable oil" }

muffins: {
  steps: [ bake: { text: "Bake at \${0°F + (oven - 0°F)} until golden." } ]
}
`,
      },
      {
        path: "locale/es.treadle",
        source: `#recipe: {
  name:        { @name: { full: "Receta" } }
  serves:      { @name: { full: "Raciones" } }
  diet:        { @name: { full: "Apta para" } }
  ingredients: { @name: { full: "Ingredientes" } }
  steps:       { @name: { full: "Elaboración" } }
  prep:        { @name: { full: "Preparación" } }
  cook:        { @name: { full: "Cocción" } }
  total:       { @name: { full: "Tiempo total" } }
}

pantry: {
  flour: "harina", milk: "leche", eggs: "huevos", sugar: "azúcar", butter: "mantequilla"
  bakingPowder: "levadura química", oil: "aceite de girasol", blueberries: "arándanos"
  tofu: "tofu firme", turmeric: "cúrcuma molida", spinach: "espinacas"
}

pancakes: {
  name: "Tortitas"
  steps: [
    mix:  { text: "Bate la harina, la leche, los huevos y el azúcar hasta tener una masa lisa." }
    rest: { text: "Deja reposar la masa." }
    fry:  { text: "Fríe un cucharón cada vez en un poco de mantequilla." }
  ]
}

scramble: {
  name: "Revuelto de tofu"
  steps: [
    crumble: { text: "Desmenuza el tofu con los dedos." }
    fry:     { text: "Fríelo en el aceite con la cúrcuma." }
    wilt:    { text: "Añade las espinacas y remueve hasta que se ablanden." }
  ]
}

muffins: {
  name: "Magdalenas de arándanos"
  steps: [
    mix:  { text: "Mezcla los ingredientes húmedos con los secos y añade los arándanos." }
    fill: { text: "Reparte la masa en un molde de doce huecos con cápsulas." }
    bake: { text: "Hornea a \${oven} hasta que estén doradas." }
  ]
}
`,
      },
    ],
  },
  {
    id: "typo",
    title: "A typo, caught by its shape",
    files: [
      {
        path: "main.treadle",
        source: `#recipe: {
  name:   #string
  serves: #int & 1..12
  vegan?: #bool
}

pancakes: #recipe & {
  name:   "Pancakes"
  serves: 40    // past what the shape allows
  vegna:  true  // a field the shape does not name
}
`,
      },
    ],
  },
  {
    id: "numbers",
    title: "Numbers, units and functions",
    files: [
      {
        path: "main.treadle",
        source: `third: 1/3          // exact: a rational, not 0.333…
sum:   2 + 1/3      // 7/3 — exact stays exact; 0.1 + 0.2 is a float
area:  (3m)²        // 9m² — powers and their units, as mathematics writes them
trip:  90km/h * 2h  // 180km
boil:  100°C

rect(w, h): w * h           // a function: it computes, and never calls itself
room:  rect(3m, 4m)         // 12m²
wider: math.max(3m, 250cm)  // 3m — the library's functions live in \`math\`

#slug: pattern\`[a-z][a-z0-9-]*\`  // treadle's own matcher: linear time, one answer everywhere
id:    #slug & "pancakes"

batches: { for n in 1..3 { ("x\${n}"): n * 4 } }  // generated, and finite

ready: $device.now + 25min  // not known yet: a formula the host runs, so not exported
`,
      },
    ],
  },
  {
    id: "choices",
    title: "Choices and defaults",
    files: [
      {
        path: "main.treadle",
        source: `mode: *"light" | "dark" | "auto"  // "light", unless something chooses

#circle: { radius: #int }
#square: { side: #int }
logo:    (#circle | #square) & { side: 4 }  // only the square admits side

wait:   90_000ms & (90s | 2min)  // 90s: the arm keeps its spelling
size:   *"m" | "s" | "l"
narrow: size & ("m" | "l")       // "m": the meet keeps the default that survives
count:  (1 | 2) & 3              // no arm survives: each refuses 3
`,
      },
    ],
  },
];
