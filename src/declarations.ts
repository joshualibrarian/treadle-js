import { foldName } from "./characters.ts";
import type { Binding, Path } from "./fields.ts";
import type { Span } from "./source.ts";
import { HOST_TAG_RULE, isHostTagName, type TagParser } from "./tags.ts";
import type { UnitDeclaration, UnitDraft } from "./units.ts";
import type { Value } from "./value.ts";

/** What a bundle declares beyond its fields: its units, facets, axes and oracles' contracts, and the tags its host gives. */
export interface Declarations {
  /** Each unit by its name, with the measure it belongs to (SPEC §6.2). */
  readonly units: Readonly<Record<string, UnitDeclaration>>;
  /** Each facet by its name (SPEC §6.3). */
  readonly facets: Readonly<Record<string, FacetDeclaration>>;
  /** Every axis in declaration order, which for facets is nesting order (SPEC §6.4). */
  readonly axes: readonly string[];
  /** Each oracle's contract, by the name it declares an oracle (SPEC §10.3). */
  readonly contracts: Readonly<Record<string, ContractDeclaration>>;
  /** Each of the host's own tags by its name, with its parser (SPEC §8.1). */
  readonly tags: Readonly<Record<string, TagParser>>;
}

/** What a load declares, filled in as it reads: its own copy of what it was handed. */
export interface DeclarationTable {
  units: Record<string, UnitDraft>;
  facets: Record<string, FacetDeclaration>;
  axes: readonly string[];
  contracts: Record<string, ContractDeclaration>;
  readonly tags: Readonly<Record<string, TagParser>>;
}

/** A table of `declarations` of its own, which a load fills in without touching what it was handed: a host's, each facet
 *  read as a load reads it, or a base's (`ofBase`), each as the base's load read it. */
export const declarationTableOf = (
  declarations: Partial<Declarations>,
  { ofBase = false }: { ofBase?: boolean } = {},
): DeclarationTable => ({
  units: { ...declarations.units },
  facets: ofBase
    ? { ...declarations.facets }
    : Object.fromEntries(Object.entries(declarations.facets ?? {}).map(([name, facet]) => [name, facetRead(facet)])),
  axes: [...(declarations.axes ?? [])],
  contracts: { ...declarations.contracts },
  tags: ofBase ? { ...declarations.tags } : hostTags(declarations.tags ?? {}),
});

/** A host's tags, refused where one has a name no host's tag may have (SPEC §8.1). */
function hostTags(tags: Readonly<Record<string, TagParser>>): Readonly<Record<string, TagParser>> {
  for (const name of Object.keys(tags)) {
    if (!isHostTagName(name)) {
      throw new RangeError(`${JSON.stringify(name)} cannot be a host's tag — ${HOST_TAG_RULE}`);
    }
  }
  return { ...tags };
}

/** A host's facet, its listed keys read as every key is (SPEC §2.1). */
const facetRead = (facet: FacetDeclaration): FacetDeclaration =>
  facet.keys ? { ...facet, keys: facet.keys.map(foldName) } : { ...facet };

/** An oracle's contract: every fragment's composed, and where the first is written (SPEC §10.3). */
export interface ContractDeclaration {
  readonly shape: Value;
  readonly span: Span;
  /** @internal Each fragment's contract, in load order: a failure is said at the first that refuses (SPEC §12.2). */
  readonly parts?: readonly { readonly shape: Value; readonly span: Span }[];
  /** @internal The definitions as contracts read them, apart from the bundle's reading of them (SPEC §10.3). */
  readonly definitions?: ReadonlyMap<string, Binding>;
}

/** A facet's keys: those it lists, or those its pattern matches (SPEC §6.3). */
export interface FacetDeclaration {
  /** The keys it lists. */
  readonly keys?: readonly string[];
  /** The source of the pattern its keys match. */
  readonly pattern?: string;
}

/** What a host's value is checked against: the part of a `$name` contract that describes it. */
export interface ContractCheck {
  shape: Value;
  contractName: string;
  path: Path;
  span: Span;
  /** A constant's, whose required fields the answer leaves out wait for a run (SPEC §10.2). */
  constant?: true;
}
