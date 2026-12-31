# Third-party notices

The [MIT license](LICENSE) covers the original Isn't Agent source and documentation. Keep the copyright and license notices for any third-party materials you redistribute.

## Fonts

Each bundled font is distributed under the SIL Open Font License 1.1. The following files contain the authors' notices and license terms.

- [Archivo](docs/landing/assets/Archivo-OFL.txt), [Inter Tight](docs/landing/assets/Inter-Tight-OFL.txt) and [IBM Plex Mono](docs/landing/assets/IBMPlexMono-OFL.txt)
- [Instrument Sans](apps/web/src/shared-run/brand/InstrumentSans-OFL.txt) and [Space Grotesk](apps/web/src/shared-run/brand/SpaceGrotesk-OFL.txt)

The framework web build includes the notices for the four fonts it uses in `FONT-LICENSES.txt`. Pool Shark ships its own copies under `licenses/`.

## Software

Dependencies retain their own licenses. See the root, runtime and optional evaluation lockfiles for versions and package license metadata. The web builds generate `DEPENDENCIES.md` for bundled JavaScript. Keep this alongside the build and include upstream licenses and notices when distributing installed dependencies or container images.

## Reference data

Pool Shark includes a county-level compilation from the U.S. Census Bureau's 2020–2024 American Community Survey five-year tables B25024 and B19013 and 2024 national county Gazetteer. The snapshot records the source URLs. The Census Bureau provides the [original data](https://www.census.gov/about/policies/citation.html). The application calculates its own rankings.

Maps, geocoding, individual parcel records, aerial images and model services are retrieved separately. Their providers set the terms for access, attribution, reuse and redistribution. Check those terms before using or sharing results. No property search results or aerial photographs are included in this repository.
