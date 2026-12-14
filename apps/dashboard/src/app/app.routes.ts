import { Route } from '@angular/router';
import { Home } from './home/home';
import { ListenerList } from './pages/listener-list';
import { ListenerDetail } from './pages/listener-detail';
import { ListenerEditor } from './pages/listener-editor';
import { EndpointEditor } from './pages/endpoint-editor';
import { History } from './pages/history';
import { Configuration } from './pages/configuration';
import { Performance } from './pages/performance';
import { Playground } from './pages/playground';

export const appRoutes: Route[] = [
  {
    path: '',
    component: Home,
    children: [
      { path: '', component: ListenerList },
      { path: 'configuration', component: Configuration },
      { path: 'developer/playground', component: Playground },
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
