cd ~/pwa/quorum-gate

rm -rf .angular/cache
npx nx reset

npx nx build gateway --configuration=production --skip-nx-cache
npx nx build dashboard --configuration=production --skip-nx-cache
