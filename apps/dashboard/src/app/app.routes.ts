import { Route } from '@angular/router';
import { Home } from './home/home';
import { ListenerList } from './pages/listener-list';
import { ListenerDetail } from './pages/listener-detail';
import { ListenerEditor } from './pages/listener-editor';
import { EndpointEditor } from './pages/endpoint-editor';
import { History } from './pages/history';
import { Performance } from './pages/performance';
import { Playground } from './pages/playground';
import { Benchmark } from './pages/benchmark';
import { ListenerConfig } from './pages/listener-config';

export const appRoutes: Route[] = [
  {
    path: '',
    component: Home,
    children: [
      { path: '', component: ListenerList },
      { path: 'config', component: ListenerConfig },
      { path: 'developer/playground', component: Playground },
      { path: 'developer/performance', component: Benchmark },
      { path: 'listeners/new', component: ListenerEditor },
      { path: 'listeners/:listenerId/edit', component: ListenerEditor },
      { path: 'listeners/:listenerId/history', component: History },
      { path: 'listeners/:listenerId/performance', component: Performance },
      {
        path: 'listeners/:listenerId/endpoints/new',
        component: EndpointEditor,
      },
      {
        path: 'listeners/:listenerId/endpoints/:endpointId/edit',
        component: EndpointEditor,
      },
      { path: 'listeners/:listenerId', component: ListenerDetail },
    ],
  },
];
