# LIB-COMPAT-001 — compatibilité .NET 9/10/11

Candidat 7.1.0-preview.1, non publié. AuthGate inchangé. Les contrats purs restent net9.0 : les API modernes existantes rendent une migration .NET Standard invasive et inutile pour les consommateurs 9–11. Les bibliothèques techniques sont multi-cibles. Aucun changement de code métier. Les versions existantes des dépendances 9/10 sont préservées sauf JwtBearer 10 ciblé. La cible 11 utilise les versions déclarées dans les projets.

## Validation obligatoire
Installer SDK 11 et runtimes SDK 9, 10 et 11. Depuis ce dépôt :

```powershell
dotnet --list-sdks
dotnet --list-runtimes
dotnet restore Itech.Common.slnx
dotnet build Itech.Common.slnx -c Release --no-restore
dotnet test Itech.Common.slnx -c Release --no-build --no-restore
dotnet pack Itech.Common.slnx -c Release --no-build --no-restore -o artifacts -p:PackageVersion=7.1.0-preview.1
```

Vérifier les groupes lib/ et dépendances nuspec, tester les consommateurs réels, dont AuthGate net9 sur une branche locale sans changer sa production. Ne pas publier avant validation. Publication rendue manuelle pour éviter une diffusion automatique du candidat. Les tests existants sont exécutables sur les trois runtimes. Le SDK .NET et NuGet ne sont pas accessibles dans le conteneur de préparation : aucun build/test C# ni pack n'a été exécuté.
